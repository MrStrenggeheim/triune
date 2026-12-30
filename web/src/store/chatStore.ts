// Modified for Triune.
import { startupInputReceiptKey } from "@/lib/startupInputReceipts";
import { runtimeNoticesChanged } from "@/lib/runtimeNoticeEvents";
import {
  nextWorkspaceOrder,
  sessionWorkspacePatch,
  workspacePatch,
  type WorkspaceObservation,
} from "@/lib/workspaceTransition";
import { invalidateLiveWorkspaceComparisons } from "@/lib/workspaceFileEvents";
import {
  recordTranscriptLoadedRange,
  setTranscriptReaderHydrator,
  transcriptReaderScope,
} from "@/lib/transcriptReaderCheckpoint";
import {
  conversationSynchronization,
  type SynchronizationAttempt,
} from "./conversationSynchronization";
import { recordConvergence, stampConvergenceBlocks } from "@/lib/convergenceDiagnostics";
import { insertRecoveredBlocks } from "./recoveryPlacement";
import { indexPendingInputs, pendingInputIds, receiptInputIds } from "./pendingInputReceipts";
import { upsertCanonicalItem } from "./transcriptReplay";
import { pendingPeerReceiptPlacement, projectPeerReceipts } from "@/lib/peerMessagePlacement";
import { markInputLifecycle } from "@/lib/inputDiagnostics";
import {
  sessionUpdatesSocket,
  isRetryableTranscriptError,
  type TranscriptCursor,
  type TranscriptResponse,
} from "@/lib/sessionUpdatesSocket";
import { deferredToolOutputs, referencedOutputHeader } from "@/lib/deferredToolOutput";
import { savedToolBody } from "@/lib/events";
import { readReferencedEvent, readTranscriptEvents } from "@/lib/transcriptEventStream";
import {
  normalizeTranscript,
  replaceNativePreviewContent,
  type NativePreviewContentUpdate,
  orderTranscriptBlocks,
  refreshItemPositions,
  transcriptIndex,
  itemPosition,
  type TranscriptAnchor,
} from "@/lib/transcriptOrder";
import { reconcileQuestionBatches } from "@/lib/questionBatches";
import { getCachedServerInfo, pendingServerInfoProbe } from "@/lib/capabilities";
import {
  finishRecall,
  persistMessageQueue,
  readQueuedMessages,
  recallScope,
  writeQueuedMessages,
} from "@/lib/queuedMessagePersistence";
import {
  messageInputKind,
  readMessageCommunication,
  type MessageCommunication,
} from "@/lib/messageCommunication";
import { getBasePath } from "@/lib/basePath";
// Conversation models outlive their views and consume the tab's shared updates
// socket (with SSE compatibility for legacy servers).
// Saved items upsert by ID and sort by server position.
// Previews and itemless records carry explicit anchors and local sequence.
// Pending input stays in its send/ack lane; the renderer projects its boundary
// before grouping assistant work, preserving draft ownership and stable keys.

import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { createStore, useStore, type StoreApi, type UseBoundStore } from "zustand";
import type {
  AnyBlock,
  ElicitationBlock,
  ErrorBlock,
  MessageContentBlock,
  TextDone,
  ToolGroup,
  UserMessageBlock,
} from "@/lib/blocks";
import { userInputElicitationKey } from "@/lib/askUserQuestion";
import {
  isCodexElicitation,
  LIVE_ITEM_PREFIX,
  PENDING_FILE_PREFIX,
  structuredErrorFields,
} from "@/lib/blocks";
import { BlockStream } from "@/lib/blockStream";
import { itemsToBlocks } from "@/lib/itemsToBlocks";
import {
  isMessageItem,
  preserveInputAttachments,
  type ConversationItem,
  type MessageItem,
} from "@/lib/conversationItems";
import { buildBubbles } from "@/lib/renderItems";
import { emitBrowserActionRequest } from "@/lib/browserActionBus";
import { emitUiOpenFile } from "@/lib/uiFileRequests";
import {
  ApiError,
  apiErrorFromResponse,
  approve as approveElicitation,
  isElicitationUnavailable,
  bindOnlyOnlineRunner,
  createSession,
  getSessionSlim,
  readQueueBinding,
  sessionMetadataAuthority,
  applySessionMetadataRouting,
  getSessionUsage,
  fetchSessionItemsAround,
  fetchSessionItemsPage,
  HOST_OFFLINE_CODE,
  INITIAL_WINDOW_ITEMS,
  SESSION_HISTORY_PAGE_SIZE,
  interrupt as interruptSession,
  openSessionStream,
  postEvent,
  type PostEventResponse,
  type SessionItemsPage,
  updateSession,
  setCodexNextTurnPermissions,
} from "@/lib/sessionsApi";
import { isStaleCursorError } from "@/lib/staleCursor";
import type {
  McpServerStartup,
  SessionSyncEvent,
  SessionInputConsumedEvent,
  SessionViewer,
  StreamEvent,
} from "@/lib/events";
import { createPresenceIdleTracker } from "@/lib/presenceIdle";
import { randomUUID } from "@/lib/randomUUID";
import { conversationRegistry, type ConversationEntry } from "./conversationRegistry";
import { createInitialConversationState, isConversationStateKey } from "./conversationState";
import { getStreamSlotManager, type StreamSlot } from "./streamSlots";
import { observeConversationStream } from "./streamObservation";
import { SnapshotBackfill } from "./snapshotBackfill";
import { updateLoadedResourceItems } from "./resourceItemUpdates";
import {
  SSE_STALL_TIMEOUT_MS,
  parseEvent,
  parseSseStream,
  withStallGuard,
  type SseStreamResult,
} from "@/lib/sse";
import { clearSseLog, pushSseEvent } from "@/lib/sseEventLog";
import {
  childSessionsQueryKey,
  scheduleChildListRefetch,
  type ChildSessionInfo,
} from "@/hooks/useChildSessions";
import { sessionItemsQueryKey } from "@/hooks/useSessionItems";
import type { Conversation, ConversationsPage } from "@/hooks/useConversations";
import {
  filtersFromConversationQueryKey,
  insertNewRowsIntoPages,
  markRecentlyCreated,
  overlayTitleIntoCaches,
  PROJECT_LABEL_KEY,
  removeIdsFromPages,
  type ConversationsInfiniteData,
} from "@/lib/sessionListCache";
import { recordOptimisticTitle } from "@/lib/optimisticTitles";
import {
  initializeSessionDraftPersistence,
  getSessionDraft,
  setSessionDraft,
  waitForSessionDraftSave,
  type SessionDraft,
} from "@/lib/sessionDrafts";
import { forgetUnsentSend, peekUnsentSend, rememberUnsentSend } from "@/lib/unsentSends";
import { isSideChatCommand, usesNativeSideChatFork } from "@/lib/sideChat";
// Re-exported below so existing `@/store/chatStore` importers keep working; the
// pure helpers live in a leaf module so low-level session hooks can gate on temp
// ids without an import cycle back to the store.
import { isTempConvId, newTempConversation } from "@/lib/tempConversationId";
import { useTerminalActivityStore } from "./terminalActivity";
import { terminalInfoFromResource, terminalsQueryKey, type TerminalInfo } from "@/lib/terminals";
import type {
  BackgroundTaskInfo,
  ContentBlock,
  ModelUsage,
  NativeModelOption,
  PendingInput,
  SandboxStatus,
  Session,
  SessionStatus,
} from "@/lib/types";
import { uploadFile } from "@/lib/filesApi";
import { attachmentKey } from "@/lib/attachments";
import type { ActiveResponse } from "./types";
import { supportsEffortControl } from "@/lib/sessionCapabilities";
import { fetchHarnessCatalog, type HarnessCatalog } from "@/lib/agentLabels";
import { claudePermissionModeFromSession } from "@/lib/claudePermissionMode";
import { codexApprovalModeFromSession } from "@/lib/codexApprovalMode";
import { codexPlanModeFromSession, isCodexNativeSession } from "@/lib/codexPlanMode";
import {
  authenticatedFetch,
  getCurrentAuthorId,
  getCurrentUserId,
  resolveSessionHost,
  subscribeIdentity,
} from "@/lib/identity";
import {
  getTriuneHostConfig,
  getTriuneServerIdentity,
  isHostRoutingEnabled,
  mobileChatAllowed,
} from "@/lib/host";
// Routing-free emit primitive (not "@/lib/analytics", which pulls in useLocation
// and would form a routing↔store import cycle).
import { emitInteractionPhase, startTimedInteraction } from "@/lib/analyticsEmit";
import {
  markSessionCreated,
  onLiveBlock,
  onResponseEnd,
  onResponseStart,
} from "./interactionTelemetry";
import {
  getDirectSessionHost,
  getSessionHost,
  subscribeSessionHostChanges,
  sessionRoutingSnapshot,
  type SessionRoutingGuard,
} from "@/lib/sessionHost";
import { taskNotificationMarkerContent, withoutAttachedMarkers } from "@/lib/systemMessage";
import {
  CODEX_NATIVE_SUBAGENT_WRAPPER,
  CODEX_TERMINAL_SIDE_CHAT_LABEL_KEY,
  isNativeTerminalSession as isNativeTerminalSessionFn,
  nativeCodingAgentForHarness,
  WRAPPER_LABEL_KEY,
} from "@/lib/nativeCodingAgents";
import type { ReplyQuote, StoredReplyDraft } from "@/lib/replyDraft";
import { quoteAnchor, rememberQuoteAnchors } from "@/lib/quoteAnchors";
import { toast } from "@/lib/notifications";

export interface SendOptions {
  sourceDraftRevision?: string;
  /** Host captured when this message first entered the queue. */
  expectedHostId?: string;
  queuedInput?: QueuedMessage;
  nativeChildAction?: "steer";
  nativeChildTurnId?: string;
  /** Compact is a control event, not a user-message turn. */
  command?: "compact";
  /** Client-only quote provenance, retained if the composer needs to retry. */
  replyDraft?: StoredReplyDraft;
  /**
   * Fires synchronously after `createSession` returns for a brand-new
   * session (before the first message is posted). Callers use this
   * to navigate `/` → `/c/:newId`. ChatPage's URL effect calls
   * `switchTo(newId)`, which no-ops via the same-id guard because
   * `send` already set `conversationId` before the callback.
   */
  onConversationCreated?: (conversationId: string) => void;
  /**
   * Stable id to reuse for this send instead of generating a fresh one.
   * Set by ChatPage when retrying a `failedSendDraft` so the server-side
   * dedup recognises the retry and does not re-dispatch to the runner.
   */
  stableId?: string;
  /**
   * Reuse the optimistic bubble already on the target entry (pushed by
   * `beginLocalConversation`) instead of pushing a fresh one, so the navigate-
   * first flow's POST doesn't duplicate the message the user already sees. Its
   * `content` is already set; `session.input.consumed` pops it FIFO as usual.
   */
  reusePendingTempId?: string;
  /**
   * Target session id, overriding the active `conversationId` — so the navigate-
   * first background POST lands on the created session even after the user moves
   * to another chat. Defaults to the active conversation.
   */
  pinnedConversationId?: string;
  /**
   * Failure handler that OWNS the send's error UX. When set, `send` reports the
   * failure here instead of its default surfacing (no error block appended, no
   * `failedSendDraft` restored) — for callers like a codex `/side` whose failure
   * belongs to their own surface (a toast + resetting the side-chat tab), not the
   * parent transcript/composer. The optimistic bubble is still rolled back and
   * status still settles.
   */
  onError?: (message: string, reason?: "target" | "conflict" | "pending") => void;
  /** Local ownership of the pending message, before upload or HTTP acknowledgement. */
  onAdmitted?: () => void;
  /** The store retained the input for later dispatch (no native acceptance yet). */
  onQueued?: () => void;
  /** HTTP acceptance; this does not imply model consumption. */
  onAccepted?: () => void;
}

/**
 * A title-less conversation row for the sidebar cache (renders like a fresh
 * session). `provisional` marks the client-only `temp:` row so the sidebar
 * disables per-row mutations until it's rekeyed to the real id.
 */
export interface LocalConversationProject {
  id: string | null;
  name: string;
}

function makeConvRow(
  id: string,
  provisional = false,
  project?: LocalConversationProject,
): Conversation {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    object: "conversation",
    title: null,
    created_at: now,
    updated_at: now,
    labels: project?.id === null ? { [PROJECT_LABEL_KEY]: project.name } : {},
    permission_level: null,
    ...(project?.id ? { project_id: project.id } : {}),
    ...(provisional ? { provisional: true } : {}),
  };
}

/** Upsert one row into every `["conversations", ...]` cache variant. */
function upsertConvRow(row: Conversation, removeId?: string): void {
  if (queryClient === null) return;
  const rowMap = new Map([[row.id, row]]);
  const removeSet = removeId ? new Set([removeId]) : null;
  for (const [key, data] of queryClient.getQueriesData<ConversationsInfiniteData>({
    queryKey: ["conversations"],
  })) {
    if (!data) continue;
    const base = removeSet ? (removeIdsFromPages(data, removeSet).data ?? data) : data;
    const { data: next } = insertNewRowsIntoPages(
      base,
      rowMap,
      filtersFromConversationQueryKey(key),
    );
    if (next !== data) queryClient.setQueryData(key, next);
  }
}

/**
 * Move the sidebar row from the temp id to the real one. `markRecentlyCreated`
 * keeps it in the first-page fetch until the search index catches up; the WS
 * `session_added` frame then finds it present and skips it (no duplicate).
 */
function rekeyConvRow(
  tempId: string,
  realId: string,
  text: string,
  project?: LocalConversationProject,
): void {
  if (queryClient === null) return;
  const realConv = makeConvRow(realId, false, project);
  recordOptimisticTitle(realId, text);
  markRecentlyCreated(realConv);
  upsertConvRow(realConv, tempId);
}

/** Drop the sidebar row for a temp id (on create failure). */
function removeConvRow(tempId: string): void {
  if (queryClient === null) return;
  const tempIds = new Set([tempId]);
  for (const [key, data] of queryClient.getQueriesData<ConversationsInfiniteData>({
    queryKey: ["conversations"],
  })) {
    const { data: next } = removeIdsFromPages(data, tempIds);
    if (next !== data) queryClient.setQueryData(key, next);
  }
}

/**
 * Start a client-only conversation synchronously, before `createSession` runs:
 * one temp id (`temp:*`) shared by the sidebar row, the registry entry, and the
 * URL; the optimistic first message pushed into the entry; made active so the
 * caller can `navigate('/c/<tempConvId>')` at once. `switchTo` paints it and
 * skips binding for a temp id; ChatPage suppresses server-scoped fetches for it.
 *
 * Returns the temp id + the bubble's `pendingMsgTempId` for
 * `hydrateLocalConversation`, or `null` with no query cache (tests).
 */
/**
 * The model/agent identity the optimistic conversation should show while
 * `createSession` is in flight. Every field mirrors the SAME normalized create
 * request the POST sends — NOT raw picker state — so the temp view matches the
 * session that binds. When cost-control routing is on the composer renders the
 * routing label over any model, so the model fields stay `null` there.
 */
export interface OptimisticSessionModel {
  /** The `model_override` the create POSTs, or `null` when none (default/routing). */
  modelOverride: string | null;
  /** The agent's resolved default model id, shown when there's no override. Omit
   *  to leave `llmModel` unset (composer reads "agent default"). */
  llmModel?: string | null;
  /** The `reasoning_effort` the create POSTs, or `null`. */
  reasoningEffort?: string | null;
  /** Normalized brain/session harness (e.g. `"claude-sdk"`), NOT the picker's
   *  `*-native` id. Omit when unknown; the composer tolerates a null harness. */
  harness?: string | null;
  /** Model context window, when known up front. Omit to leave unset. */
  contextWindow?: number | null;
  /** The `cost_control_mode_override` the create POSTs. `"on"` makes the
   *  composer render the routing label instead of a model. */
  costControlModeOverride?: "on" | "off" | null;
  /** The `subagent_routing_override` the create POSTs, when set. */
  subagentRoutingOverride?: "on" | "off" | null;
  /** Bound agent identity for the composer, when resolved. */
  boundAgentId?: string | null;
  boundAgentName?: string | null;
  /** Selected host id, so the temp composer can evaluate routing's per-family
   *  gateway guard against the real chosen host during the pre-session window. */
  hostId?: string | null;
}

export function beginLocalConversation(
  text: string,
  files: File[] | undefined,
  provisional = newTempConversation(),
  project?: LocalConversationProject,
  model?: OptimisticSessionModel,
): { tempConvId: string; pendingMsgTempId: string; createToken: string } | null {
  if (queryClient === null) return null;
  const { id: tempConvId, token: createToken } = provisional;
  pendingSeq += 1;
  const pendingMsgTempId = `pend_${pendingSeq}`;

  // Sidebar row under the same id the URL shows.
  recordOptimisticTitle(tempConvId, text);
  upsertConvRow(makeConvRow(tempConvId, true, project));

  const fileBlocks: MessageContentBlock[] = (files ?? []).map((file) => {
    const filename = file.name || "image.png";
    const fileId = `pending:${attachmentKey(file)}`;
    return file.type.startsWith("image/")
      ? { type: "input_image" as const, file_id: fileId, filename }
      : { type: "input_file" as const, file_id: fileId, filename };
  });
  const content: MessageContentBlock[] = [
    ...fileBlocks,
    ...(text.trim() ? [{ type: "input_text" as const, text }] : []),
  ];
  const selfAuthor = getCurrentAuthorId();
  const bubble: PendingUserMessage = {
    tempId: pendingMsgTempId,
    stableId: createToken,
    content,
    initialDraft: { text, files: files ?? [] },
    createdAtS: Math.floor(Date.now() / 1000),
    ...(selfAuthor !== null ? { author: selfAuthor } : {}),
  };

  // Seed the model/agent identity so the optimistic composer shows the selected
  // model (with the caller's pending spinner) instead of the previous session's
  // or a blank one. Every field mirrors the normalized create request; when
  // cost-control routing is on the composer renders the routing label over any
  // model, so a routing create simply leaves the model fields null.
  const modelSeed: Partial<ConversationState> =
    model === undefined
      ? {}
      : {
          sessionModelOverride: model.modelOverride,
          sessionModelSeeded: true,
          sessionReasoningEffort: model.reasoningEffort ?? null,
          boundAgentId: model.boundAgentId ?? null,
          boundAgentName: model.boundAgentName ?? null,
          sessionHostId: model.hostId ?? null,
          ...(model.llmModel !== undefined ? { llmModel: model.llmModel } : {}),
          ...(model.harness !== undefined ? { sessionHarness: model.harness } : {}),
          ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
          ...(model.costControlModeOverride !== undefined
            ? { costControlModeOverride: model.costControlModeOverride }
            : {}),
          ...(model.subagentRoutingOverride !== undefined
            ? { subagentRoutingOverride: model.subagentRoutingOverride }
            : {}),
        };

  const entry = conversationRegistry.acquire(tempConvId);
  entry.setState({
    ...modelSeed,
    pendingUserMessages: [bubble],
    loadingConversation: false,
    status: "streaming",
  });
  useChatStore.setState({ conversationId: tempConvId });
  conversationRegistry.setActive(tempConvId);
  publishActiveChat();
  return { tempConvId, pendingMsgTempId, createToken };
}

/** Whether a temporary conversation still owns its unsent first message. */
export function hasPendingLocalMessage(tempConvId: string): boolean {
  const state = conversationRegistry.peek(tempConvId)?.getState();
  return state !== undefined && holdsInitialDraft(state);
}

/** Whether a first message is still held for startup; nothing queued may overtake it. */
export function holdsInitialDraft(state: Pick<ConversationState, "pendingUserMessages">): boolean {
  return state.pendingUserMessages.some((message) => message.initialDraft !== undefined);
}

/** Keep a conversation's queued messages from sending until the user retries each one. */
function suspendQueuedMessages(conversationId: string): void {
  setActive((s) => ({
    queuedMessages: s.queuedMessages.map((m) =>
      m.conversationId === conversationId ? { ...m, requiresRetry: true } : m,
    ),
  }));
}

/**
 * Hydrate a client-only conversation onto its real server id once
 * `createSession` returns: rekey the registry entry (carrying the optimistic
 * bubble), the send chain, and the sidebar row from `tempConvId` to `realId`;
 * flip the store + URL when still viewing it; then bind the stream and send
 * the first message unless the create already accepted it durably.
 *
 * Navigate-away safe: the registry/chain/sidebar rekey is id-addressed and
 * always runs. The store flip + `navigate` run ONLY when still on `tempConvId`,
 * so a background create can't yank a user who has moved to another chat.
 */
export function hydrateLocalConversation(
  tempConvId: string,
  realId: string,
  agentId: string,
  text: string,
  files: File[] | undefined,
  pendingMsgTempId: string,
  skill: { name: string; args: string } | null,
  navigate: (to: string, opts?: { replace?: boolean }) => void,
  isStillViewing: () => boolean = () => true,
  project?: LocalConversationProject,
  initialInputAccepted = false,
  onAccepted?: () => void,
  initialInputId?: string,
): void {
  const shouldSend = !initialInputAccepted && hasPendingLocalMessage(tempConvId);
  const restoredDraft = conversationRegistry.peek(tempConvId)?.getState().failedSendDraft;
  // Registry entry (carrying the optimistic bubble) + the sidebar row, both
  // id-addressed. Rekey the row BEFORE the caller's refetch so a lagging index
  // can't drop it. No send-chain migration: the composer is read-only for a temp
  // id, so no send is ever keyed under it — the hydrating `send` below enters
  // the chain under the real id directly.
  conversationRegistry.rekey(tempConvId, realId);
  rekeyConvRow(tempConvId, realId, text, project);
  if (restoredDraft) {
    setterFor(realId)({ failedSendDraft: { ...restoredDraft, conversationId: realId } });
  }

  const stillViewing = useChatStore.getState().conversationId === tempConvId && isStillViewing();
  if (stillViewing) {
    useChatStore.setState({ conversationId: realId });
    conversationRegistry.setActive(realId);
    publishActiveChat();
    navigate(`/c/${realId}`, { replace: true });
  }

  if (!shouldSend) {
    if (initialInputAccepted) {
      setterFor(realId)((state) => ({
        startupPending: true,
        pendingUserMessages: state.pendingUserMessages.map((message) =>
          message.tempId === pendingMsgTempId
            ? {
                ...message,
                ...(initialInputId ? { stableId: initialInputId, itemId: initialInputId } : {}),
                posted: true,
                initialDraft: undefined,
                serverOwnedInitial: true,
              }
            : message,
        ),
      }));
    }
    // Stop may have restored the draft while the create request was in flight.
    const cancel =
      initialInputAccepted && restoredDraft ? interruptSession(realId) : Promise.resolve();
    void cancel
      .catch((err) => {
        const { code } = describeSendFailure(err);
        setterFor(realId)((state) => ({
          blocks: [
            ...state.blocks,
            makeClientErrorBlock("Couldn't cancel the saved first message. Try Stop again.", code),
          ],
        }));
      })
      .then(() => ensureBoundSession(agentId, useChatStore.getState, undefined, realId))
      .catch(() => {
        // bindStream records load failures on the conversation.
      });
    return;
  }

  const store = useChatStore.getState();
  if (skill !== null) {
    // Slash command: the server resolves the skill and emits its own receipt +
    // echo, which `sendSlashCommand` renders. Drop the plain-text placeholder
    // bubble so it isn't duplicated, and clear the create-window "streaming"
    // status (set by `beginLocalConversation`, no `sendLatchedAt`) so
    // `sendSlashCommand` arms its own latch and owns the failure-settle — else a
    // failed command would strand the conversation in "streaming" (see B1).
    setterFor(realId)((s) => ({
      pendingUserMessages: s.pendingUserMessages.filter((p) => p.tempId !== pendingMsgTempId),
      status: "idle",
      sendLatchedAt: null,
    }));
    void store.sendSlashCommand(skill.name, skill.args, agentId, {
      pinnedConversationId: realId,
      onAccepted,
    });
    return;
  }
  // Plain message: reuse the bubble already on the entry. `send` →
  // `ensureBoundSession` (existing-session branch) binds the real stream (the
  // rekeyed entry has no live pump), so no explicit bind here.
  void store.send(text, agentId, files, {
    pinnedConversationId: realId,
    reusePendingTempId: pendingMsgTempId,
    onAccepted,
  });
}

/**
 * Discard a client-only conversation (create failed): drop the sidebar row and
 * the registry entry. Returns whether the discarded conversation was still the
 * one on screen, so the caller can navigate back to the landing route.
 */
export function removeLocalConversation(tempConvId: string): boolean {
  const wasViewing = useChatStore.getState().conversationId === tempConvId;
  removeConvRow(tempConvId);
  if (wasViewing) {
    // Reset the store to the landing state first (switchTo(null) does the full
    // mirrored-field reset), THEN release the entry.
    void useChatStore.getState().switchTo(null);
  }
  conversationRegistry.release(tempConvId);
  return wasViewing;
}

/**
 * A user message awaiting its `session.input.consumed` event.
 *
 * Inserted by `send` before the POST is awaited so the bubble renders
 * immediately, then matched FIFO by the consumed handler. FIFO works
 * here because client posts and server consumed events are both
 * strictly ordered within one session — we don't need to correlate by
 * itemId, which would force us to wait for the POST response and
 * miss any consumed event that races ahead of it.
 *
 * `tempId` is a client-only identifier used for two things: rollback
 * on POST failure (filter the array by tempId) and React keying of
 * the pending bubble. It is NOT the server-assigned item id — the
 * real id comes from the consumed event when we promote into `blocks`.
 */
export interface PendingUserMessage {
  tempId: string;
  /** Persisted pending rows participate in canonical order before consumption. */
  itemId?: string;
  position?: number;
  anchor?: TranscriptAnchor;
  /** Idempotency identity sent with this input, also used by persisted receipts. */
  stableId?: string;
  /** The create accepted this placeholder before returning uploaded file ids. */
  serverOwnedInitial?: boolean;
  content: MessageContentBlock[];
  communication?: MessageCommunication;
  /** Unsent draft awaiting session/model readiness, including unuploaded files. */
  initialDraft?: { text: string; files: File[] };
  /** Client epoch seconds stamped ONCE at send time — the optimistic
   *  bubble's display timestamp. Stamping here (not at render or
   *  promotion) keeps the shown time pinned to when the user hit send.
   *  Absent on snapshot-replayed entries (server carries no stamp). */
  createdAtS?: number;
  /** Author email for this pending message. Set at send time for fresh sends; set from the snapshot's created_by for replayed entries (which may differ from the current viewer). Used as fallback when session.input.consumed arrives without created_by (native-terminal path). */
  author?: string;
  /**
   * Whether this send's POST has settled (the server accepted it).
   * From that point the server can account for the message — a native
   * send is replayed by the snapshot's `pending_inputs` until its
   * round-trip commits it; a non-native send is already persisted — so
   * `switchTo` must NOT stash a posted bubble across navigation. A
   * stale client copy would resurrect a bubble the server has since
   * resolved (committed + consumed-event missed while away), which
   * nothing can ever clear: the stuck-forever pending message. Unset
   * on snapshot-replayed entries (they're already server-owned).
   */
  posted?: boolean;
  /**
   * The server's pending-input id from the accepted POST. The bubble keeps
   * `tempId` as its React key, so this is its only link to the entry a
   * receipt names. Snapshot-replayed entries carry that id as `tempId`.
   */
  pendingId?: string;
  /**
   * Sent to a native-terminal session while its turn was running. The vendor
   * agent reads such a message only after its current step (e.g. a running
   * tool call), so it stays below the running turn until
   * `session.input.consumed` promotes it. No turn or status change says
   * whether it was read.
   */
  sentMidTurn?: boolean;
  /** Already a conversation item, so it only marks that item as not read yet. */
  inConversation?: boolean;
}

/** A follow-up waiting for after-turn admission; IndexedDB retains unsynced payloads. */
export interface QueuedMessage extends QueueTarget {
  sourceDraftRevision?: string;
  interrupted?: boolean;
  recallId?: string;
  pendingId?: string;
  author?: string;
  hostId?: string;
  serverState?: "saving" | "accepted" | "error";
  deliveryError?: string;
  serverContent?: ContentBlock[];
  fileMetadata?: { name: string; type: string; lastModified: number }[];
  dispatching?: boolean;
  workspaceRoot?: string;
  workspaceRevision?: string;
  /** Captured at enqueue time so background dispatch preserves the control. */
  command?: "compact";
  /** Opaque client-only id, distinct across reloads. */
  queueId: string;
  /** Fully-assembled message text (mentions/quotes already applied). */
  text: string;
  replyDraft?: StoredReplyDraft;
  /** Attachments to send with the message. */
  files?: File[];
  /** Owning conversation, so a switch/idle only flushes its own queue. */
  conversationId: string;
  /**
   * Agent bound when the message was queued, so it flushes to the agent it was
   * composed for even if the binding changed meanwhile (e.g. a `/model` switch).
   * Falls back to the current `boundAgentId` when absent.
   */
  agentId?: string;
  /**
   * Stable 32-char hex id for this logical message submit. Generated once at
   * enqueue time and kept across retries so the server-side append is
   * idempotent — a re-post of the same message after a network failure does
   * not insert a duplicate conversation item. Optional for backward
   * compatibility with serialized queue state that predates this field.
   */
  stableId?: string;
  /** A failed send stays queued until the user explicitly retries or edits it. */
  requiresRetry?: boolean;
  /** Saved while the POST was outstanding. A refused retry is a different state. */
  awaitingReceipt?: boolean;
  /** The captured destination is unsafe to retry. Only a new composer submission may send. */
  requiresTargetReview?: boolean;
  /** The session's host was offline; held until it reconnects, then sent. */
  waitingForHost?: boolean;
}

/**
 * A workspace path queued for the composer's "@"-mention chips. ``isDir``
 * marks a folder (delivered with a trailing ``/``); ``lineRange`` marks a
 * specific span of a file (delivered as ``path:start-end``), e.g. from the
 * file viewer's "Attach to agent" button.
 */
export interface ComposerAttachment {
  path: string;
  isDir: boolean;
  lineRange?: { start: number; end: number };
}

/**
 * Identity key for a composer attachment, used to dedup the queue and the
 * drained chips. Keyed on path + dir-ness + line range (not path alone) so a
 * whole-file attach and a partial-line attach of the same file — or two
 * distinct line ranges from the file viewer — remain separate, while an exact
 * re-attach is collapsed. The single source of truth for "same attachment?"
 * across the store queue, the drain effect, and ``attachMention``.
 */
export function composerAttachmentKey(a: ComposerAttachment): string {
  return `${a.path}|${a.isDir}|${a.lineRange ? `${a.lineRange.start}-${a.lineRange.end}` : ""}`;
}

/**
 * State owned by a SINGLE conversation.
 *
 * Every field here describes one conversation: its transcript, turn
 * lifecycle, binding, usage, and stream. Each lives on its own registry entry
 * (see `conversationRegistry`), projected onto the root store for whichever
 * conversation is on screen. A new field belongs here only if it still makes
 * sense for a conversation the user is NOT looking at.
 */
export interface ConversationState {
  /** Supersession waits for this conversation to receive focus before navigation. */
  redirectToConversationId: string | null;
  /**
   * Flat block list (history + streaming). Renderer walks this.
   *
   * Terminal-observed (claude-native) live streaming inserts a
   * provisional `text_done` block keyed `live:<messageId>` at the
   * position its first chunk arrived, updated in place as chunks stream
   * and replaced by the authoritative item when it commits. Keeping the
   * preview in `blocks` (not a separate lane) is what makes a later
   * tool/elicitation card render below it. See `applyLiveDelta` and the
   * `text_done` branch of `pumpStreamEvents`.
   */
  blocks: AnyBlock[];
  /** User messages POSTed but not yet acked via session.input.consumed. */
  pendingUserMessages: PendingUserMessage[];
  /**
   * Recent shell mirrors and the bubbles they settled. Retaining both client
   * and server ids protects later inputs from duplicate or legacy receipts.
   */
  settledShellInputs: {
    itemId: string;
    tempId?: string;
    pendingId?: string;
    contentKey?: string;
  }[];
  /** Lifecycle of the most recent send. `null` when idle pre-send. */
  activeResponse: ActiveResponse | null;
  interruptRequest: {
    requestId: string;
    responseId: string | null;
    phase: "sending" | "unconfirmed" | "ready";
  } | null;
  /**
   * Response ids whose assistant bubbles should remain labelled cancelled.
   *
   * Native terminal integrations can persist a partial assistant message after
   * the active-response sidecar has moved on. Keeping this small durable list
   * lets the renderer label that persisted partial as interrupted by response
   * id instead of relying only on the transient `activeResponse`.
   */
  interruptedResponseIds: string[];
  status: "idle" | "streaming";
  /**
   * Server-side session status, driven by `session.status` SSE events.
   *
   * Distinct from `status` (which is a UI-local "is a send in flight"
   * flag): `sessionStatus` tracks whether the agent loop is actually
   * running on the server. Adds the `waiting` state — surfaces while
   * the parent agent loop is parked on the async-work drain
   * (background tools / sub-agents) — which the local `status` flag
   * cannot represent.
   *
   * Seeded from the snapshot on bind so a refresh on a running session
   * shows "Working…" immediately. Updated by `session.status` SSE events
   * for the rest of the session lifetime.
   */
  sessionStatus: SessionStatus;
  turnRetry: { responseId: string; reason: NonNullable<Session["turnRetry"]> | null } | null;
  workspaceSwitching: boolean;
  workspaceObservation: WorkspaceObservation | null;
  backgroundTaskCount: number;
  /**
   * Per-shell detail behind `backgroundTaskCount`, kept in lockstep with it,
   * so the UI can list each running background shell. Empty when none are
   * tracked (or an older runner reported only the count).
   */
  backgroundTasks: BackgroundTaskInfo[];
  /**
   * Why a still-`running` session is parked, e.g. "permission prompt".
   * Terminal-backed agents can block on a dialog the web UI does not
   * mirror, so the working indicator names it instead of shimmering with
   * no explanation. `null` whenever the session is not parked.
   */
  blockedOn: string | null;
  /**
   * Whether the active session is a native-terminal wrapper
   * (claude-native / codex-native), derived from the `triune.wrapper`
   * label on bind. Web messages on these sessions are NOT persisted at
   * POST time — they round-trip through the vendor TUI and reconcile via
   * the transcript forwarder's `session.input.consumed` event, which can
   * arrive AFTER a transient `idle`/`failed` status. The `session.status`
   * handler reads this to avoid clearing the optimistic bubble before its
   * consumed event lands (see that handler). `false` on `/`, before the
   * snapshot resolves, and for non-native sessions.
   */
  isNativeTerminalSession: boolean;
  /**
   * Whether this is a native-terminal wrapper whose model is chosen inside the
   * vendor TUI (qwen/goose/cursor/pi/opencode) rather than through a Triune
   * model picker. The composer status line hides its model/effort label for
   * these — Triune's bound `llmModel` is just an unused default (it would
   * otherwise read e.g. "claude-sonnet-4-6" on a Qwen session). claude-/codex-
   * native DO expose a Triune picker, so they keep the label. `false` on
   * `/`, before the snapshot resolves, and for non-native sessions.
   */
  nativeVendorOwnsModel: boolean;
  /**
   * Server-bound agent id for the active conversation, read from
   * `GET /v1/sessions/{id}.agent_id` during bind. `null` while the
   * snapshot is in flight, on `/`, or for legacy conversations that
   * pre-date the sessions API and have no agent binding.
   */
  boundAgentId: string | null;
  /**
   * Human-readable name of the bound agent, read from
   * `GET /v1/sessions/{id}.agent_name` during bind. `null` while the
   * snapshot is in flight, on `/`, or when the agent row is missing.
   */
  boundAgentName: string | null;
  /** True while `switchTo` is fetching session metadata and the first history page. */
  loadingConversation: boolean;
  /** Error from the snapshot fetch in `switchTo`, if any. */
  conversationLoadError: Error | null;
  /**
   * The active session's REAL model override (server ``model_override``):
   * what the next turn actually uses, ``null`` when none and the agent
   * ``llmModel`` default applies. Session-scoped: hydrated from the session
   * snapshot on bind and kept in sync on
   * ``setModel`` / terminal ``/model`` switches. The ``/model`` readout never
   * uses a cross-session preference as if it were an applied override.
   */
  sessionModelOverride: string | null;
  /**
   * This session's effective reasoning effort from the server's persisted
   * ``reasoning_effort``. ``null`` when the harness has no effort control or
   * none is set.
   *
   * Conversation-scoped for the same reason as ``sessionModelOverride``: two
   * live conversations can sit at different efforts, and a warm switch back
   * re-projects this rather than re-binding.
   */
  sessionReasoningEffort: string | null;
  sessionModelSeeded: boolean;
  /**
   * Selected host id seeded at optimistic create, so the temp composer can run
   * routing's per-family gateway guard against the real chosen host before the
   * server session (which then owns ``hostId``) exists. ``null`` when unknown.
   */
  sessionHostId: string | null;
  /**
   * Per-session cost-control switch for the active session: ``"on"``
   * activates the spec's configured cost-control mode, ``"off"``
   * disables cost control, ``null`` defers to the spec default.
   * Session-scoped: hydrated from the session snapshot on bind and written
   * through `setCostControlMode`.
   */
  costControlModeOverride: "on" | "off" | null;
  /**
   * Routing switch for the sub-agents the active session spawns: ``"on"``
   * routes them, and ``"off"`` runs them on the default model. ``null``
   * comes back for a session created before the switch became explicit and
   * reads the same as ``"off"``. Session-scoped: hydrated from the snapshot
   * on bind and written through `setSubagentRouting`.
   */
  subagentRoutingOverride: "on" | "off" | null;
  /**
   * Per-session Codex collaboration-mode flag. Hydrated from
   * ``triune.codex_native.collaboration_mode`` on bind and updated by the
   * web toggle or native Codex TUI events. False for non-Codex sessions.
   */
  codexPlanMode: boolean;
  /**
   * Permission mode of a running claude-native session, e.g. ``"auto"``.
   * Hydrated from ``triune.claude_native.permission_mode`` on bind
   * (falling back to the launch flag) and updated by the composer's mode
   * picker. Empty string when unknown — a non-Claude session, or a mode set
   * via ``permissions.defaultMode`` that never reaches the launch args. The
   * composer hides the picker rather than showing a guessed mode.
   */
  claudePermissionMode: string;
  /**
   * Last native-observed subsequent-turn permission preset.
   * Hydrated only from ``triune.codex_native.next_turn_permissions_v1``
   * and validated ``session.codex_next_turn_permissions_v1`` events.
   * Legacy current-scope labels/events and mutation acknowledgements do not set it.
   * Empty means custom, unknown, or not yet observed.
   */
  codexApprovalMode: string;
  /**
   * True when older items exist before the loaded history window. Binds
   * hydrate only the most recent page (see `fetchSessionItemsPage`);
   * scroll-up `loadMoreHistory` pages older until this goes false.
   */
  hasMoreHistory: boolean;
  /** True while a `loadMoreHistory` fetch is in flight. */
  loadingMoreHistory: boolean;
  /**
   * The item id at the start of the current `blocks` history window —
   * used as the `before` cursor for the next `loadMoreHistory` page
   * fetch. `null` until the first snapshot is hydrated.
   */
  oldestItemId: string | null;
  /** Earliest canonical position, including metadata that renders no block. */
  historyWindowStartPosition: number | null;
  /** Requested reader extent is not proof that its canonical rows are loaded. */
  historyWindowRestorePosition: number | null;
  /** Validated transport progress belongs to retained membership, not its observation. */
  transcriptCheckpoint: { scope: string; cursor: TranscriptCursor } | null;
  /**
   * The text + attachments of a send that failed before the server took
   * ownership of it, handed back so the composer can restore them for a
   * retry. Without this the message is simply gone: `submit` clears the
   * composer optimistically, and a first message carried in from the
   * landing screen has already had its draft dropped and its pending
   * prompt destructively consumed — so an upload 415 or a runner 503 left
   * the user with an error and nothing to resend. The composer drains this
   * (matching on conversation id) and clears it.
   *
   * A second composer failure leaves the earlier input in the retry queue.
   * Recovery requires a session ID. The landing composer binds a session before sending.
   */
  failedSendDraft: {
    conversationId: string;
    hostId?: string;
    queueBinding?: string | null;
    queueOwner?: string;
    /** The editable draft was released at local admission. */
    locallyAdmitted?: boolean;
    text: string;
    files: File[];
    stableId?: string;
    replyDraft?: StoredReplyDraft;
    /**
     * The send is known refused (an error answer to the POST, a snapshot
     * rejection naming its item, or an unanswered untouched retry of such a
     * send): its persisted item cannot prove delivery; only a live
     * `session_input_consumed` can. `false` for a plain transport failure.
     */
    serverRefused?: boolean;
    /**
     * The POST got no answer and the follow-up verdict fetch failed too, so
     * the item in the transcript may predate the runner's verdict. The composer
     * restores the text regardless; the next live acknowledgement or snapshot
     * settles it (see `committedItemProvesDelivery`).
     */
    unsettled?: boolean;
  } | null;
  /**
   * Stable id set by the failedSendDraft restore path so the next send()
   * call can reuse it instead of generating a fresh UUID, preventing a
   * duplicate dispatch on retry.
   */
  pendingRetryStableId: string | null;
  /**
   * A failed-send draft the composer has restored, kept until the send's fate
   * is known: a committed item under its `stable_id` proves the POST reached
   * the server, `delivered` flips true, and the composer drops the restored
   * text (see ChatPage's retraction effect). User edits win over the retraction.
   */
  restoredSendDraft: {
    conversationId: string;
    hostId?: string;
    queueBinding?: string | null;
    queueOwner?: string;
    stableId: string;
    text: string;
    files: File[];
    replyDraft?: StoredReplyDraft;
    /** Carried over from `failedSendDraft.serverRefused`; see there. */
    serverRefused?: boolean;
    delivered: boolean;
  } | null;
  /**
   * When a send last latched THIS conversation's `status` to "streaming", or
   * `null`. Conversation-scoped, not a module global, because `status` is now
   * per-conversation: two conversations can each hold a hung send, and a single
   * shared timestamp would let recovering one strand the other (its `status`
   * stays "streaming" but can no longer age out — see `sendLatchIsStranded`).
   * Lives on the entry so the timestamp and the `status` it guards always
   * travel together (adoption on new-chat, eviction, mirroring).
   */
  sendLatchedAt: number | null;
  /**
   * LLM model identifier from the bound agent's spec for the active
   * session, e.g. ``"anthropic/claude-sonnet-4-6"``. Populated from
   * the session snapshot on bind; ``null`` before bind or when the
   * agent has no explicit model.
   */
  llmModel: string | null;
  /**
   * A model switch the harness has not confirmed yet: the requested model
   * from the moment the PATCH lands until the harness's own report
   * (``session.model``) or a ``model_change_not_applied`` error settles it.
   * Drives the composer's pending indicator; never display state for the
   * chip itself (the chip keeps showing ``llmModel`` — the truth).
   */
  pendingModelChange: string | null;
  /**
   * Effective brain harness for the active session (override-aware),
   * e.g. ``"claude-sdk"`` or ``"pi"``. Populated from the session
   * snapshot on bind; drives the composer pill's harness suffix.
   */
  sessionHarness: string | null;
  /**
   * Parent conversation whose `/side` command is waiting for its fork, or null.
   * Set when the command is sent and consumed by the next `session_created` on
   * that conversation, so only the user who typed `/side` is moved into it — a
   * background sub-agent spawn must never yank anyone.
   */
  awaitingSideChatFor: string | null;
  /**
   * The active session's sub-agent head name (e.g. `"gpt"`), or null for a
   * top-level session. Set from the snapshot on bind; lets a head sub-agent's
   * composer identity name the head rather than the bundle orchestrator.
   */
  subAgentName: string | null;
  /**
   * Context window size in tokens for the active session's model,
   * as looked up server-side. ``null`` before bind or when the
   * model is not in litellm's registry.
   */
  contextWindow: number | null;
  /**
   * Provider-reported input token count from the most recent
   * ``response.completed`` SSE event's ``usage.input_tokens``.
   * Authoritative (not an estimate). ``null`` until the first
   * completed response arrives in this session.
   */
  tokensUsed: number | null;
  /**
   * Cumulative session spend in USD, server-computed (the same total
   * the cost-budget policy gates on). Hydrated independently of the
   * session metadata and updated by ``session.usage`` SSE events.
   * ``null`` while unknown or unpriced, never a misleading ``$0.00``.
   */
  sessionCostUsd: number | null;
  /**
   * Per-model usage breakdown over the active session's subtree (itself +
   * sub-agents), keyed by raw harness model id. Hydrated separately on
   * bind and replaced wholesale by ``session.usage`` SSE events
   * that carry a per-model change (an event without it leaves the cached
   * map untouched). ``null`` until per-model usage is recorded. The
   * agent-info popover renders this directly; any aggregate view (total
   * tokens, total cost) is derived from this map on the frontend.
   */
  sessionUsageByModel: Record<string, ModelUsage> | null;
  /**
   * Worktree branch checked out for the active session, surfaced in the
   * composer status line. Seeded from the session snapshot on bind
   * (stable per session). ``null`` before bind or when the session uses
   * no worktree.
   */
  gitBranch: string | null;
  /**
   * Current Claude Code todo list for `triune claude` sessions.
   * Populated from the session snapshot on bind and updated by
   * `session.todos` SSE events. Empty array for non-claude-native
   * sessions or before the first poll tick from the forwarder.
   */
  todos: {
    content: string;
    status: "pending" | "in_progress" | "completed";
    activeForm: string;
  }[];
  /** Runner-owned model picker rows for the active native session. */
  codexModelOptions: NativeModelOption[];
  /**
   * True while the runner is auto-creating the terminal for a
   * terminal-first session (claude-native / codex-native). Seeded from
   * the session snapshot's `terminal_pending` field on bind and
   * updated by `session.terminal_pending` SSE events. Drives the
   * spinner on the Terminal pill; once false, the UI relies purely on
   * whether a terminal resource exists. Always false for
   * non-terminal-first sessions.
   */
  terminalPending: boolean;
  /**
   * Epoch ms when this client last asked a host to launch a runner for the
   * open session outside the send path. The runner
   * is coming up but nothing on the wire says so yet: the session is not
   * newly created, so the liveness startup grace doesn't apply, and no turn
   * is in flight, so it would otherwise read as idle `runner_asleep` and
   * show nothing at all. Feeds `useSessionLiveness` as a `starting` nudge
   * and self-expires after `STARTING_GRACE_S`. `null` when no such launch
   * is outstanding. Also stamped when the session's managed sandbox reports
   * `ready`: its runner is up, but its terminal is not created yet.
   */
  runnerLaunchedAt: number | null;
  /**
   * Users currently viewing this session (presence circles in the
   * chat header). Replaced wholesale by every `session.presence` SSE
   * event — the wire protocol is full-state, never deltas — and
   * seeded by the stream's snapshot-on-connect. Includes the current
   * user themself; display components filter self out. Reset on
   * `switchTo` so a stale list never bleeds across conversations.
   */
  viewers: SessionViewer[];
  /**
   * Managed-sandbox launch progress for the bound session. Seeded
   * from the session snapshot's `sandbox_status` field on bind and
   * updated by `session.sandbox_status` SSE events; a `ready` event
   * clears it back to `null`. Drives the provisioning indicator on
   * the session page. Always `null` for sessions without a managed
   * launch.
   */
  sandboxStatus: SandboxStatus | null;
  /**
   * The `action_required` details the user dismissed for this session's launch, or `null`.
   * Keeps the launch's banner hidden while it keeps asking for the same thing; a
   * `session.sandbox_status` event for any other stage clears it.
   */
  sandboxActionDismissed: string | null;
  /** Managed startup accepts sends durably before its first harness dispatch. */
  startupPending: boolean;
  hasStartupInputReceipts: boolean;
  /**
   * Native MCP startup progress, cleared when startup settles or live
   * assistant text arrives. Failures/cancellations stay in host diagnostics,
   * not the conversation. Null for harnesses that report no MCP startup.
   */
  mcpStartup: Record<string, McpServerStartup> | null;
  /**
   * Only native harnesses report MCP startup. Track launch pending separately
   * from the terminal pill so metadata cannot consume its rearm signal.
   */
  mcpStartupLaunch: { pending: boolean; dismissed: boolean };
  /**
   * Transient /btw sidechat overlay state (question + answer from `/btw`).
   * Set by `session_btw_sidechat` SSE events, cleared on Escape or dismiss.
   * Not persisted across page reloads. `null` when no overlay is open.
   */
  btwSidechat: { question: string; answer: string; truncated: boolean } | null;

  // Internal mutable bookkeeping. NOT meant to be subscribed to.
  abortController: AbortController | null;
  /**
   * Monotonic guard for the loaded history window. Bumped whenever the
   * window is reset (`switchTo`, `bindStream` hydration, the reconnect
   * re-hydrate fallback) so an in-flight window read (`loadMoreHistory`,
   * `reconcileOnReconnect` and its re-hydrate fallback) fetched against
   * a previous window is dropped instead of writing a stale page or
   * cursor into the new one.
   */
  historyGeneration: number;
  /** Bubble that should pulse briefly (highlight on nav jump). */
  flashItemId: string | null;
  /**
   * Workspace files/folders queued to drop into the active composer's
   * "@"-mention chips from outside the composer — e.g. the file viewer's
   * "Attach to agent" button, which lives far from the composer in the tree.
   * The composer drains this on change and clears it.
   */
  pendingComposerAttachments: ComposerAttachment[];
}

/**
 * State that belongs to the APP, not to any one conversation.
 *
 * These fields describe the single active view (which conversation is on
 * screen, what its composer is holding). They stay on the root store when
 * per-conversation state moves out.
 */
/** One side chat's unsent composer contents. */
export interface SideChatComposerDraft {
  starting?: boolean;
  quotes?: ReplyQuote[];
  text: string;
  files: File[];
}

/** The empty composer, shared so an absent entry keeps a stable identity (a
 *  fresh object per render would re-render every subscriber). */
export const EMPTY_SIDE_CHAT_COMPOSER: SideChatComposerDraft = { text: "", files: [] };

export interface AppChatState {
  /** The conversation currently on screen. `null` on `/`. */
  conversationId: string | null;
  /**
   * Side-chat child to open as a soft tab in the Workspace rail, or null.
   * `AppShell` observes it, opens/selects that child's side-chat tab on the
   * (still-active) main chat, and clears it — the user stays in the main
   * conversation, the side chat lives beside it. App-global (NOT
   * conversation-scoped) so a value set on the parent isn't lost to the entry
   * split. Set on the `/side` latch (`awaitingSideChatFor`) matching a
   * `session_created`; unlike the old flow there is no navigation.
   *
   * Carries `parentId` (the conversation the side chat belongs to) so the
   * matching parent's rail consumes it — a fork that resolves after the user
   * navigated to another conversation is NOT dropped into the wrong parent's
   * tabs.
   */
  sideChatToOpen: { childId: string; parentId: string } | null;
  /** Visible, writable side chat that receives selections from its parent. */
  sideChatSelectionTarget: { childId: string; parentId: string } | null;
  /**
   * Initial composer text for a freshly-opened side chat, keyed by its child
   * conversation id. Set when a generic `/side <question>` opens an empty side
   * chat (its own managed fork) so the typed question isn't lost — the side
   * chat's composer seeds from and consumes it on mount rather than firing a
   * turn at a runner that is still launching. App-global (the side chat lives in
   * the main chat's rail, not its own entry). Keyed by a `pending:` tab id, it is
   * instead the "Ask in side chat" selection that tab's composer quotes.
   */
  sideChatDrafts: Record<string, string>;
  /**
   * Unsent composer state per side-chat child id, retained across the pane's
   * unmounts (rail tab switch, breakpoint cross, drawer teardown). In-memory
   * only: `File` values aren't serializable.
   */
  sideChatComposers: Record<string, SideChatComposerDraft>;
  /**
   * Messages submitted while the agent is busy, held client-side (not yet
   * POSTed) and shown in the composer's queue strip. The head is flushed
   * FIFO — one per turn — when the session goes idle. Stored locally across reloads.
   *
   * One flat array across ALL conversations (each entry carries its
   * `conversationId`), so it is app-global rather than per-conversation:
   * `flushBackgroundQueues` drains conversations the user has navigated
   * away from.
   */
  queuedMessages: QueuedMessage[];
  recoveredMessages: QueuedMessage[];
  /**
   * True when this tab could not take an origin-wide stream slot for a
   * conversation it needed to open: every slot is held by other tabs and this
   * tab had no background stream of its own to reclaim. The active conversation
   * still opens (over budget), so the app keeps working; the banner warns the
   * user to close tabs. Cleared once this tab holds a slot again.
   */
  streamBudgetExceeded: boolean;
  /**
   * Whether the user dismissed the too-many-tabs banner for the CURRENT
   * over-budget episode. Reset when `streamBudgetExceeded` goes false→true, so a
   * fresh episode re-shows it rather than nagging within one episode.
   */
  streamBudgetBannerDismissed: boolean;
}

/** Actions exposed on the root store. */
export interface ChatActions {
  setWorkspaceSwitching: (
    sessionId: string,
    switching: boolean,
    observation?: WorkspaceObservation,
  ) => void;
  send: (text: string, agentId: string, files?: File[], opts?: SendOptions) => Promise<void>;
  clearSideChatToOpen: () => void;
  /** Open a generic side chat as a rail tab under `parentId`, seeding its
   *  composer with `draft` (the typed `/side` question) so it isn't lost while
   *  the fork launches. */
  openSideChatWithDraft: (childSessionId: string, draft: string, parentId: string) => void;
  /** Clear a side chat's seeded composer draft (called after it's consumed). */
  clearSideChatDraft: (childSessionId: string) => void;
  /** Update one side chat's unsent composer state (text + attachments). */
  updateSideChatComposer: (
    childSessionId: string,
    mutate: (current: SideChatComposerDraft) => SideChatComposerDraft,
  ) => void;
  /** Drop a side chat's unsent composer state (sent, or the tab was closed). */
  clearSideChatComposer: (childSessionId: string) => void;
  /**
   * Queue a message client-side instead of POSTing it now, for a send made
   * while the agent is busy. The head is flushed automatically (FIFO, one per
   * turn) when the session next goes idle — see the `session_status` handler.
   * `conversationId` targets a live conversation beside the visible one (a side chat).
   */
  enqueueMessage: (
    text: string,
    files?: File[],
    replyDraft?: StoredReplyDraft,
    conversationId?: string,
    onAdmitted?: () => void,
    sourceDraftRevision?: string,
  ) => void | Promise<boolean>;
  /** Let a conversation's messages held for an offline host flush again. */
  releaseHostHeldMessages: (conversationId: string) => void;
  /** Remove a queued message by id (the strip's per-row delete). */
  dequeueMessage: (queueId: string) => void;
  /** Await remote deletion before consuming the source of an edited queue item. */
  deleteQueuedMessage: (queueId: string, loaded?: SessionDraft) => Promise<boolean>;
  loadQueuedMessageDraft: (queueId: string) => Promise<SessionDraft | undefined>;
  /**
   * Reorder a queued message within its own conversation (the strip's
   * drag-to-reorder). Moves `queueId` so it sits before `beforeQueueId`, or to
   * the end of its conversation's run when `beforeQueueId` is null. Only
   * reorders among the same conversation's messages — the flat `queuedMessages`
   * array interleaves conversations, so other conversations' entries keep their
   * absolute positions. No-op if the id isn't queued or the move is a no-op.
   */
  reorderQueuedMessage: (queueId: string, beforeQueueId: string | null) => void;
  /**
   * Send a queued message NOW instead of waiting for the idle flush (the
   * strip's per-row steer). Removes it from the queue and POSTs it: on an
   * SDK harness the server live-injects it into the running turn; the
   * optimistic bubble promotes on POST. No-op if the id isn't queued.
   */
  steerMessage: (queueId: string) => void;
  /**
   * Steer EVERY queued message of a conversation, in queue (FIFO) order, so the
   * whole backlog reaches the running turn now instead of draining one per
   * idle. Sends chain per conversation, so order is preserved. No-op when the
   * conversation has nothing queued or no agent to send to.
   */
  steerAllQueuedMessages: (conversationId: string) => void;
  /**
   * Drop and return all queued messages for a conversation. Called when a
   * conversation is deleted so its queue can't linger in memory (it would never
   * flush — you can't be bound to a deleted session), or a side chat closes.
   */
  clearQueuedMessages: (conversationId: string) => QueuedMessage[];
  /** Put back messages taken by `clearQueuedMessages`, ahead of any queued since. */
  restoreQueuedMessages: (messages: QueuedMessage[]) => void;
  /**
   * Flush the queue head if the session is idle and ready. Level-triggered:
   * safe to call on any state change (idempotent — no-ops when busy, when the
   * queue is empty, or when the head isn't for the bound conversation). POSTing
   * the head starts a turn → the session goes busy → this no-ops until the next
   * idle, so the queue drains FIFO one per turn. Defaults to the visible conversation.
   */
  maybeFlushQueuedHead: (conversationId?: string) => void;
  /**
   * Flush queued messages for conversations OTHER than the active one, whose
   * status in the `["conversations"]` cache is idle. The active conversation is
   * owned by {@link maybeFlushQueuedHead}; this covers a queue whose session the
   * user has navigated away from (its SSE stream is gone, so it can't drain
   * itself). Sends one message per idle conversation per call: uploads any
   * attachments then posts via `postEvent` — the same two-phase sequence
   * send() runs (no active-session state touched, no optimistic bubble — it
   * re-hydrates on return). Level-triggered + idempotent; safe to over-fire.
   */
  flushBackgroundQueues: () => void;
  /**
   * Invoke a skill by posting a ``slash_command`` event — the same wire
   * shape the REPL sends. The server resolves the skill, persists the
   * visible receipt + hidden ``<skill>`` meta message, and forwards the
   * meta to the runner. Use this only for in-process harnesses;
   * native-terminal sessions (claude-native / codex-native) keep sending
   * plaintext so the vendor TUI loads the skill itself.
   *
   * :param name: Skill name without the leading ``/``, e.g. ``"grill-me"``.
   * :param args: Raw argument text typed after the command, ``""`` if none.
   */
  sendSlashCommand: (
    name: string,
    args: string,
    agentId: string,
    opts?: SendOptions,
  ) => Promise<void>;
  stop: (
    conversationId?: string,
    requireObservedTurn?: boolean,
    readOnly?: "discover" | "check",
  ) => Promise<void>;
  switchTo: (conversationId: string | null, options?: { observe?: boolean }) => Promise<void>;
  submitApproval: (
    elicitationId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
    meta?: Record<string, unknown>,
    // The conversation the elicitation belongs to. Omitted (undefined) targets
    // the active conversation; a side-chat approval card passes its child id so
    // the verdict resolves the CHILD's elicitation, not the main conversation's.
    conversationId?: string,
  ) => Promise<void>;
  /**
   * Set the active session's effort. ``null`` clears the override.
   */
  setEffort: (effort: string | null, conversationId?: string) => Promise<void>;
  /**
   * Set the active session's model. For claude-native, the server also injects
   * ``/model`` into the tmux pane so the in-binary picker tracks the change.
   *
   * ``expectConfirmation`` marks the pick pending until the harness's own
   * report (or a not-applied error) settles it — pass it for sessions
   * whose chip renders the reported model (claude-/codex-native).
   */
  setModel: (
    model: string | null,
    opts?: { expectConfirmation?: boolean; reasoningEffort?: string | null },
    conversationId?: string,
  ) => Promise<void>;
  /**
   * Set the active session's cost-control switch — optimistic local
   * flip, then PATCH; the server's canonical value (or a rollback on
   * failure) settles the state. ``null`` clears back to the spec
   * default. No-ops when there is no active conversation.
   */
  setCostControlMode: (mode: "on" | "off" | null, conversationId?: string) => Promise<void>;
  /**
   * Set the active session's sub-agent routing switch — optimistic local
   * write, then PATCH; the server's canonical value (or a rollback on
   * failure) settles the state. Two-state: ``"off"`` is the way back to
   * unrouted sub-agents. No-ops when there is no active conversation.
   */
  setSubagentRouting: (mode: "on" | "off", conversationId?: string) => Promise<void>;
  /**
   * Re-read the active session's routing switches (cost control + sub-agent
   * routing) from the server and apply them.
   *
   * Both are hydrated on bind only — no SSE event carries them and the
   * ``["session", id]`` query never goes stale — so a change made elsewhere
   * (another tab, the CLI, a collaborator) would otherwise stay invisible for
   * the life of the tab, and a control seeded from that stale state would show
   * a value the session no longer has. Callers re-read before showing the
   * switches. Best-effort: a failed fetch or a session switch mid-flight
   * leaves the current state alone.
   */
  refreshSessionOverrides: (conversationId?: string) => Promise<void>;
  /**
   * Toggle Codex Plan mode for the active session. No-ops when there is no
   * active conversation.
   */
  setCodexPlanMode: (enabled: boolean, conversationId?: string) => Promise<void>;
  /**
   * Switch a running claude-native session's permission mode (e.g. to
   * ``"auto"``). Rejects when the live TUI could not reach the mode, so
   * callers surface the error rather than assuming the switch landed.
   * No-ops when there is no active conversation.
   */
  setClaudePermissionMode: (mode: string, conversationId?: string) => Promise<void>;
  /**
   * Switch a running codex-native session's approval/sandbox mode (e.g. to
   * ``"full-access"``). Rejects when the live Codex thread could not accept the
   * update, so callers surface the error rather than assuming it landed.
   * No-ops when there is no active conversation.
   */
  setCodexApprovalMode: (mode: string, conversationId?: string) => Promise<void>;
  /**
   * Fetch the next page of older messages and prepend them to `blocks`.
   *
   * No-ops when `hasMoreHistory` is false, `loadingMoreHistory` is true,
   * or there is no active conversation / oldest-item cursor yet.
   */
  loadMoreHistory: (
    sessionId?: string,
    options?: {
      limit: number;
      signal?: AbortSignal;
      beforeCommit?: () => Promise<void>;
      readerGesture?: boolean;
    },
  ) => Promise<void>;
  /** Flash a bubble briefly; rapid calls reschedule so the latest target wins. */
  flashUserMessage: (itemId: string, conversationId?: string) => void;
  /** Queue an "@"-mention chip into the active composer from outside it. */
  addComposerAttachment: (attachment: ComposerAttachment, conversationId?: string) => void;
  /** Drain the queued composer attachments (called by the composer). */
  clearPendingComposerAttachments: (conversationId?: string) => void;
  /** Stamp {@link ChatState.runnerLaunchedAt} now — call right after a
   *  successful `launchRunner` for the open session. */
  markRunnerLaunched: (conversationId?: string) => void;
  /**
   * Compact the active session's context. Posts a ``compact`` event to the
   * server, which summarises the conversation history in-place. No-ops when
   * there is no active conversation.
   */
  compact: (conversationId?: string) => Promise<void>;
  /** Run the native harness's /clear in the session terminal. */
  clearContext: (conversationId?: string) => Promise<void>;
  /**
   * Refetch runner-backed session state for the active conversation.
   *
   * Used when a native runner comes online after being unreachable: the
   * runner-owned fields (Codex model catalog, terminal/session
   * metadata) may have changed while the browser only had a stale cached
   * snapshot. No-ops for inactive or missing conversations.
   */
  refreshSessionState: (conversationId?: string) => Promise<void>;
  refreshSessionUsage: (conversationId?: string, options?: { force?: boolean }) => Promise<void>;
  /** Dismiss the too-many-tabs banner for the current over-budget episode. */
  dismissStreamBudgetBanner: () => void;
  /** Hide the launch's `action_required` banner while the launch keeps asking for *details*. */
  dismissSandboxAction: (details: string, conversationId?: string) => void;
  /**
   * Dismiss the /btw sidechat overlay.
   * TODO: reconcile with terminal Escape on native sessions.
   */
  dismissBtwSidechat: (conversationId?: string) => void;
}

/**
 * The root store's shape: the active conversation's state, flattened
 * alongside app-global state and the actions.
 *
 * The `ConversationState` half is a projection of whichever conversation is
 * active. Reading it is how components stay agnostic about that; writing it
 * is how the single active conversation is driven today.
 */
export interface ChatState extends ConversationState, AppChatState, ChatActions {}

let queryClient: QueryClient | null = null;

function refreshStartupInputReceipts(id: string) {
  const client = queryClient;
  if (!client) return;
  const filter = { queryKey: startupInputReceiptKey(id) };
  if (!client.getQueryCache().find({ ...filter, exact: false })) return;
  // An invalidation alone can reuse an initial in-flight read from before Stop.
  void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
}

// Any semantic stream event makes a snapshot already in flight potentially
// stale. Heartbeats are filtered before this revision is bumped.
const streamEventRevisions = new Map<string, number>();
conversationRegistry.subscribeDisposed((id) => streamEventRevisions.delete(id));

// One read per entry and authority; menu reads remain independent of transcript liveness.
interface SessionUsageRead {
  entry: ConversationEntry;
  controller: AbortController;
  promise: Promise<void>;
  scope: string;
  authority: string;
  fetcher: ReturnType<typeof getTriuneHostConfig>["fetcher"];
}
const sessionUsageHydrations = new Map<string, SessionUsageRead>();
const sessionUsageHydrationTimes = new WeakMap<
  ConversationEntry,
  Omit<SessionUsageRead, "entry" | "controller" | "promise"> & { at: number }
>();
conversationRegistry.subscribeDisposed((id) => {
  sessionUsageHydrations.get(id)?.controller.abort();
  sessionUsageHydrations.delete(id);
});
const sessionUsageRevisions = new WeakMap<ConversationEntry, { cost: number; models: number }>();

// Snapshot reconciliation must teach the already-running stream pump which
// native preview messages have finalized, including warm session revisits.
const nativePreviewTombstonesByController = new WeakMap<AbortController, Set<string>>();

/**
 * Evict a conversation from the live registry.
 *
 * Called when a conversation is deleted: its entry must stop pumping and let go
 * of its stream.
 */
export function releaseConversation(id: string): void {
  conversationRegistry.release(id);
}

// Catalogs that resolved while their bind snapshot was still hydrating.
const racedNativeModelOptions = new Map<string, NativeModelOption[]>();
let pendingSeq = 0;
let stopQueuedMessagePersistence: (() => void) | null = null;
// When a send last latched local `status` to "streaming". Stamped on the way in
// and never cleared on the way out: after a normal turn `status` settles to
// "idle" on its own, so a leftover value is inert — only a `status` still
// reading "streaming" long afterwards makes it meaningful. The timestamp lives
// on each conversation's entry (`ConversationState.sendLatchedAt`), not here,
// so two hung sends can't share one scalar — see that field's note.

// A chain link must never be able to deadlock its successors. `postEvent`
// issues its fetch with no timeout, so a connection that dies mid-flight never
// settles and the send's `finally` never releases its link. Waiting on the
// prior send is therefore bounded: past this the successor proceeds anyway and
// only ordering degrades, which beats a composer that queues forever with no
// error and no recovery short of a page reload. Set well above any legitimate
// POST — a message can block on runner session-init or a sandbox-host wake,
// which take minutes — so this only ever fires on a send that is truly stuck,
// never reordering a slow one.
const SEND_CHAIN_MAX_WAIT_MS = 180_000;

function modelSelectionPending(state: ConversationState): boolean {
  // Claude reports its model before a prompt; other native CLIs may need a turn.
  return (
    state.pendingModelChange !== null ||
    (state.sessionModelSeeded && state.sessionHarness === "claude-native")
  );
}

// A native CLI can't take input until its sandbox is up, and a launch can take
// minutes; the server holds a message for less than that.
function nativeSandboxLaunching(state: ConversationState): boolean {
  return (
    state.isNativeTerminalSession &&
    state.sandboxStatus !== null &&
    state.sandboxStatus.stage !== "failed"
  );
}

// Restores a draft held through a launch whose end never reaches this tab; well
// past the time any launch is allowed to take.
const SANDBOX_LAUNCH_MAX_WAIT_MS = 20 * 60_000;

/** Whether a message sent now is held locally for startup rather than posted. */
function wouldHoldSend(state: ConversationState): boolean {
  // The server saves startup messages itself, so it needs no local hold.
  return (
    !state.startupPending &&
    (modelSelectionPending(state) ||
      nativeSandboxLaunching(state) ||
      (state.sessionModelSeeded && state.sessionHarness === null))
  );
}

/**
 * Keep the draft local while native model startup or a model switch is pending,
 * or while a native session's sandbox launches.
 */
function waitForInitialDispatch(conversationId: string, tempId: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    // One deadline at a time: the launch's while the sandbox starts, then the model's.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: "launch" | "model" | undefined;
    // Counts armed deadlines, so a model re-read can tell whether a newer one replaced it.
    let armedDeadlines = 0;
    let settled = false;
    const finish = (ready: boolean, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      unsubscribeDisposed();
      if (error) reject(error);
      else resolve(ready);
    };
    const expireAfter = (phase: "launch" | "model", ms: number, message: string) => {
      if (deadline === phase) return;
      clearTimeout(timer);
      deadline = phase;
      const armed = ++armedDeadlines;
      timer = setTimeout(() => {
        if (phase === "launch") {
          finish(false, new Error(message));
          return;
        }
        // The stream does not replay `session.model`, so a report this tab missed
        // (a dropped stream, a sleeping laptop) would fail a ready runner's message.
        // `catch` first: a failed read must still reach the final check below.
        void adoptSnapshotModel(conversationId)
          .catch(() => undefined)
          .then(() => {
            check();
            // A launch during the read re-armed the deadlines; the newer one applies.
            if (armedDeadlines === armed) finish(false, new Error(message));
          });
      }, ms);
    };
    const check = () => {
      if (settled) return;
      const entry = conversationRegistry.peek(conversationId);
      const state = entry?.getState();
      if (
        !state ||
        entry?.disposed ||
        !state.pendingUserMessages.some((p) => p.tempId === tempId && p.initialDraft)
      ) {
        finish(false);
      } else if (state.conversationLoadError || state.sessionStatus === "failed") {
        finish(
          false,
          state.conversationLoadError ?? new Error("Session failed before the message was sent."),
        );
      } else if (state.isNativeTerminalSession && state.sandboxStatus?.stage === "failed") {
        const reason = state.sandboxStatus.error;
        finish(
          false,
          new Error(
            `The session's managed sandbox failed to launch${reason ? `: ${reason}` : "."}`,
          ),
        );
      } else if (!modelSelectionPending(state) && !nativeSandboxLaunching(state)) {
        finish(true);
      } else if (nativeSandboxLaunching(state)) {
        // The model can only start once the sandbox is up.
        expireAfter(
          "launch",
          SANDBOX_LAUNCH_MAX_WAIT_MS,
          "The sandbox did not finish launching. Please retry the message.",
        );
      } else {
        expireAfter(
          "model",
          SEND_CHAIN_MAX_WAIT_MS,
          "The model did not finish starting. Please retry the message.",
        );
      }
    };
    const unsubscribe = conversationRegistry.subscribe((id) => {
      if (id === conversationId) check();
    });
    const unsubscribeDisposed = conversationRegistry.subscribeDisposed((id) => {
      if (id === conversationId) finish(false);
    });
    check();
  });
}

/** Settle a seeded model from a snapshot, under the condition `sessionBindingPatch` uses at bind. */
function snapshotModelPatch(
  session: Session,
  s: Pick<ConversationState, "sessionModelSeeded">,
): Partial<ConversationState> {
  return s.sessionModelSeeded && session.llmModel != null
    ? { llmModel: session.llmModel, sessionModelSeeded: false }
    : {};
}

/** Adopt the model a fresh session snapshot shows, in case this tab's stream missed it. */
async function adoptSnapshotModel(conversationId: string): Promise<void> {
  const entry = conversationRegistry.peek(conversationId);
  if (entry === undefined) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ACTIVE_SESSION_STATUS_RECONCILE_TIMEOUT_MS);
  let session: Session;
  try {
    session = await getSessionSlim(conversationId, { signal: controller.signal });
  } catch {
    return;
  } finally {
    clearTimeout(timeout);
  }
  // A conversation reopened under the same id during the read is a different entry.
  if (entry.disposed) return;
  entrySetter(entry)((s) => snapshotModelPatch(session, s));
}

/**
 * Read one conversation's server-side status from the sidebar cache.
 *
 * The `["conversations"]` cache is kept live by the WS `/v1/sessions/updates`
 * overlay and the poll, so it is the one view of a session's real status that
 * does not depend on this tab's own send lifecycle.
 *
 * @returns the row's status, or `undefined` when no loaded page holds the row.
 */
function cachedConversationStatus(conversationId: string): string | undefined {
  if (queryClient === null) return undefined;
  for (const [, data] of queryClient.getQueriesData<ConversationsInfiniteData>({
    queryKey: ["conversations"],
  })) {
    for (const page of data?.pages ?? []) {
      for (const row of page.data) {
        if (row.id === conversationId) return row.activity?.own_status ?? row.status;
      }
    }
  }
  return undefined;
}

/**
 * Whether local `status: "streaming"` is a stranded latch rather than a live send.
 *
 * `postEvent` issues its fetch with no timeout, so a POST whose connection dies
 * mid-flight never settles: `send`'s `finally` never runs and `status` stays
 * "streaming" forever. That flag gates both the composer and the queue, so every
 * later message queues with no error and no recovery short of a page reload. A
 * turn whose terminal SSE edge was lost strands it the same way.
 *
 * Nothing separates a stuck send from a slow one except elapsed time, so the
 * latch is overridden only once it has outlived any plausible POST AND the
 * session's own row disagrees with it. A live streaming response is never stale.
 */
function sendLatchIsStranded(s: ChatState): boolean {
  if (s.sendLatchedAt === null || Date.now() - s.sendLatchedAt < SEND_CHAIN_MAX_WAIT_MS)
    return false;
  if (s.activeResponse?.state === "streaming") return false;
  return s.conversationId !== null && cachedConversationStatus(s.conversationId) === "idle";
}

// One send chain per conversation, keyed by conversation id. A `send` waits on
// the previous send TO THE SAME CONVERSATION before issuing its POST, so
// rapid-fire messages reach the server in submission order (concurrent `fetch`
// POSTs have no ordering guarantee). Per conversation, not global: ordering is
// only meaningful within a session, and a shared chain lets a stalled send to
// one conversation delay an unrelated one. Chains only ever resolve, never
// reject.
//
// The chain is a mutable box rather than a bare promise so a new chat's chain
// can be RE-KEYED as one unit. Its `tail` is whatever the most recent entrant
// is waiting to release, so migrating the box carries every already-queued
// follower with it; replacing a bare promise under the new key would strand
// them behind the wrong link. See `enterSendChain`.
interface SendChain {
  tail: Promise<void>;
}
const sendChains = new Map<string | symbol, SendChain>();

/**
 * Sends whose POST has not settled, by stable id, flagged `true` by a consumed
 * receipt or a server-confirmed native input alias. Read by `send()`'s failure
 * path: that proof identifies this attempt even when the POST answer is lost
 * and an earlier refused attempt's item already sits in the transcript.
 */
const inFlightSends = new Map<string, boolean>();

// Selected sends own admission independently of the older turn and POST chain.
const selectedQueueSends = new Map<
  string,
  Map<
    string,
    { message: QueuedMessage; previousResponseId: string | null; responseId: string | null }
  >
>();

function releaseSelectedQueueSend(conversationId: string | null, stableId: string): void {
  if (conversationId === null) return;
  const sends = selectedQueueSends.get(conversationId);
  sends?.delete(stableId);
  if (sends?.size === 0) selectedQueueSends.delete(conversationId);
}

function selectedQueueTurn(conversationId: string, responseId: string, settled = false): void {
  const sends = selectedQueueSends.get(conversationId);
  if (!sends || !responseId) return;
  for (const [stableId, send] of sends) {
    if (responseId === send.previousResponseId && send.responseId !== responseId) continue;
    if (!settled && send.responseId === null) send.responseId = responseId;
    if (settled && send.responseId === responseId) {
      releaseSelectedQueueSend(conversationId, stableId);
    }
  }
}

/** Only the single-user viewer has unattributed browser submissions. */
function ownSubmission(author?: string | null): boolean {
  const viewer = getCurrentUserId();
  return !!viewer && (author ?? "local") === viewer;
}

/** An unconfirmed send keeps its identity until refusal or explicit destination review. */
export function canRecallQueuedMessage(row: QueuedMessage): boolean {
  return (
    (!row.queueOwner || row.queueOwner === draftPersistenceScope()) &&
    (!row.author || ownSubmission(row.author)) &&
    (!row.awaitingReceipt || !!row.interrupted || !!row.requiresTargetReview)
  );
}

function retainedSubmission(
  row: QueuedMessage,
  owner: string,
): row is QueuedMessage & { stableId: string } {
  return !!(
    row.requiresRetry &&
    row.awaitingReceipt &&
    row.stableId &&
    row.queueOwner === owner &&
    row.serverState !== "accepted" &&
    !row.command
  );
}

/** Match only server-attributed message identities, never text or attachment names. */
function submissionIds(blocks: AnyBlock[]): Set<string> {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (
      block.type !== "user_message" ||
      block.isMeta ||
      block.communication ||
      block.ctx.responseId === "pending_input" ||
      !ownSubmission(block.ctx.createdBy)
    )
      continue;
    const id =
      block.settledInputId ?? block.inputStableId ?? (block.userAuthored && block.ctx.itemId);
    if (id) ids.add(id);
  }
  return ids;
}

function reconcileQueueRows(
  rows: QueuedMessage[],
  owner: string,
  session: Session,
  ids: Set<string>,
) {
  for (const input of session.pendingInputs ?? []) {
    if (input.itemId && !input.communication && ownSubmission(input.createdBy))
      ids.add(input.itemId);
  }
  // An item can be persisted before the runner refuses it. Keep that refusal
  // even when a later turn clears the session's last error.
  return rows.flatMap((row) => {
    if (row.conversationId !== session.id || !retainedSubmission(row, owner)) return [row];
    if (snapshotRefusesSend(session, row.stableId)) return [{ ...row, awaitingReceipt: false }];
    return ids.has(row.stableId) ? [] : [row];
  });
}

function readQueueVerdict(id: string, signal: AbortSignal) {
  return getSessionSlim(id, {
    signal,
    // Receipt reads never own host routing, even if a viewer signs back in.
    routingGuard: { isCurrent: () => false, onApplied: () => {} },
  });
}

async function reconcileRestoredQueue(rows: QueuedMessage[], owner: string, lifetime: AbortSignal) {
  if (owner !== draftPersistenceScope()) return rows;
  const held = rows.filter((row) => retainedSubmission(row, owner));
  if (!held.length) return rows;
  const signal = AbortSignal.any([
    lifetime,
    AbortSignal.timeout(ACTIVE_SESSION_STATUS_RECONCILE_TIMEOUT_MS),
  ]);
  const current = () => !signal.aborted && owner === draftPersistenceScope();
  const ids = new Set(held.map((row) => row.conversationId)).values();
  let remaining = rows;
  // Two readers share one deadline. Older evidence outside the newest page stays unresolved.
  async function readNext(): Promise<void> {
    for (const id of ids) {
      if (!current()) return;
      try {
        // oxlint-disable-next-line no-await-in-loop -- Bound startup work across chats.
        const page = await fetchSessionItemsPage(id, { limit: INITIAL_WINDOW_ITEMS, signal });
        if (!current()) return;
        // oxlint-disable-next-line no-await-in-loop -- Check refusal after reading history.
        const session = await readQueueVerdict(id, signal);
        if (session.id === id && current()) {
          const receipts = submissionIds(itemsToBlocks(page.items.filter(isMessageItem)));
          remaining = reconcileQueueRows(remaining, owner, session, receipts);
        }
      } catch {
        // Offline or unauthorized reads cannot retire a stored attachment.
        continue;
      }
    }
  }
  await Promise.all([readNext(), readNext()]);
  return lifetime.aborted || owner !== draftPersistenceScope() ? rows : remaining;
}

/** Reuse the canonical window on reconnect. A versioned reset may lack session metadata. */
async function reconcileHeldQueue(id: string, blocks: AnyBlock[], snapshot?: Session) {
  const owner = draftPersistenceScope();
  if (!owner) return;
  const held = useChatStore
    .getState()
    .queuedMessages.filter((row) => row.conversationId === id && retainedSubmission(row, owner));
  if (!held.length) return;
  const ids = submissionIds(blocks);
  let session = snapshot;
  if (!session) {
    if (!held.some((row) => row.stableId && ids.has(row.stableId))) return;
    try {
      session = await readQueueVerdict(
        id,
        AbortSignal.timeout(ACTIVE_SESSION_STATUS_RECONCILE_TIMEOUT_MS),
      );
    } catch {
      return; // No verdict. Keep the retry for the next authoritative snapshot.
    }
  }
  if (session.id !== id || owner !== draftPersistenceScope()) return;
  const current = useChatStore.getState().queuedMessages;
  const next = reconcileQueueRows(current, owner, session, ids);
  if (next.length !== current.length || next.some((row, i) => row !== current[i]))
    useChatStore.setState({ queuedMessages: next });
}

/** Drop a message that is in the chat now from this tab's shelf. Another tab may have sent it. */
function takeOffShelf(conversationId: string, stableIds: unknown[], ownReceipt = true): void {
  const owner = draftPersistenceScope();
  useChatStore.setState((state) => {
    const queuedMessages = state.queuedMessages.filter(
      (row) =>
        row.conversationId !== conversationId ||
        (row.queueOwner !== undefined && (!ownReceipt || row.queueOwner !== owner)) ||
        !row.stableId ||
        !stableIds.includes(row.stableId),
    );
    return queuedMessages.length === state.queuedMessages.length ? {} : { queuedMessages };
  });
}

/** Tie a message sent from the shelf to the turn that was running when the agent read it. */
function acknowledgeSelectedQueueSend(
  conversationId: string,
  readIds: unknown[],
  clearedPendingId?: string | null,
): void {
  const sends = selectedQueueSends.get(conversationId);
  const state = setterForState(conversationId);
  const active = state?.activeResponse;
  if (!sends || !state || state.sessionStatus !== "running" || active?.state !== "streaming")
    return;
  for (const [stableId, send] of sends) {
    const pending = state.pendingUserMessages.find((message) => message.stableId === stableId);
    const matches =
      readIds.includes(stableId) ||
      (!!clearedPendingId &&
        pending !== undefined &&
        (pending.pendingId === clearedPendingId || pending.tempId === clearedPendingId));
    if (!matches || (send.responseId !== null && send.responseId !== active.responseId)) continue;
    // Native wrapper responses do not establish the vendor turn's identity.
    if (
      state.isNativeTerminalSession &&
      active.responseId !== send.previousResponseId &&
      active.responseId !== send.responseId
    )
      continue;
    send.responseId = active.responseId;
  }
}

// Sends with no conversation id yet (brand-new chat) serialize together: the
// session is created inside the chained work, so they can't key by id. A
// non-string key can never collide with a conversation id.
const NEW_SESSION_SEND_CHAIN_KEY = Symbol("new-session");

// Re-export for callers that already import it from the store.
export { isTempConvId } from "@/lib/tempConversationId";

/**
 * A temp URL with no live registry entry — a reload or fresh tab landed on a
 * `temp:` id whose client-only conversation no longer exists (it can't be
 * re-created). ChatPage redirects these to landing so the URL-keyed landing
 * selection isn't stuck on a permanently read-only phantom chat.
 */
export function isStaleTempConvId(id: string | null | undefined): boolean {
  return isTempConvId(id) && conversationRegistry.peek(id as string) === undefined;
}

/**
 * Take a slot in a conversation's send chain.
 *
 * :param conversationId: Conversation to serialize against, or ``null`` for a
 *     send whose session doesn't exist yet (a brand-new chat). Null callers
 *     share one chain, which is what orders the create-then-post race.
 * :returns: ``waitForPrior`` (a bounded wait on the prior send), ``rekey`` to
 *     call once a new chat's real session id is known, and ``releaseSend`` to
 *     call after the work settles (in a ``finally``).
 */
function enterSendChain(conversationId: string | null): {
  waitForPrior: () => Promise<void>;
  rekey: (resolvedConversationId: string) => void;
  releaseSend: () => void;
} {
  const key: string | symbol = conversationId ?? NEW_SESSION_SEND_CHAIN_KEY;
  let chain = sendChains.get(key);
  if (chain === undefined) {
    chain = { tail: Promise.resolve() };
    sendChains.set(key, chain);
  }
  const priorSend = chain.tail;
  let releaseSend: () => void = () => {};
  const slot = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  // Everything entering after us waits on our slot, so the chain stays a strict
  // FIFO of submission order.
  chain.tail = slot;
  // Captured, not re-read: `rekey` may move this chain to another key, and our
  // release must still find the box we actually queued on.
  const ownChain = chain;
  return {
    waitForPrior: async () => {
      // Bounded so a stalled send can't deadlock its successors: `postEvent`
      // has no timeout, so a POST whose connection dies never settles and its
      // link never releases. Past SEND_CHAIN_MAX_WAIT_MS the successor proceeds
      // anyway — only ordering degrades, versus a composer that queues forever.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          priorSend,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SEND_CHAIN_MAX_WAIT_MS);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    rekey: (resolvedConversationId) => {
      // A brand-new chat's id exists only after `createSession`, so this chain
      // starts under the new-session key. `ensureBoundSession` then publishes
      // that id to the store and awaits its bind — a send issued in that window
      // resolves the real id, and would find an empty chain and overtake us.
      //
      // So this MUST run while the id is still private to the creating call:
      // `ensureBoundSession` invokes it via `onSessionResolved`, immediately
      // after `createSession` and before anything publishes the id.
      //
      // The WHOLE chain moves, not just this send's slot: followers that queued
      // under the new-session key are already waiting on `ownChain.tail`, so
      // re-pointing the box preserves their order behind us. Installing a bare
      // slot at the new key instead would let a send arriving after the id is
      // published wait on US rather than on the true tail, and the two would
      // then POST concurrently and could arrive out of order.
      if (sendChains.get(resolvedConversationId) === ownChain) return;
      // A pre-existing chain under the real id can't happen (the id was just
      // minted), but if it somehow did, splice ours behind it rather than
      // dropping its queued sends on the floor.
      const existing = sendChains.get(resolvedConversationId);
      if (existing !== undefined && existing !== ownChain) {
        const priorTail = existing.tail;
        ownChain.tail = priorTail.then(() => ownChain.tail);
      }
      if (sendChains.get(NEW_SESSION_SEND_CHAIN_KEY) === ownChain) {
        sendChains.delete(NEW_SESSION_SEND_CHAIN_KEY);
      }
      sendChains.set(resolvedConversationId, ownChain);
    },
    releaseSend: () => {
      // Drop the chain when nothing is queued behind us — our slot is still its
      // tail — so the map can't grow without bound across a long session's
      // conversations. A follower would have replaced `tail`, and must keep it.
      if (ownChain.tail === slot) {
        for (const [k, v] of sendChains) {
          if (v === ownChain) sendChains.delete(k);
        }
      }
      releaseSend();
    },
  };
}
const flashTimers = new Map<string | null, ReturnType<typeof setTimeout>>();
const workspaceInvalidationTimers = new Map<string, ReturnType<typeof setTimeout>>();

// Background-flush throttle, kept OUT of store state so it can't re-trigger the
// queue effect. A conversation currently mid-POST (inFlight) or in its
// post-failure cooldown is skipped, so `flushBackgroundQueues` can't spin into
// a tight retry loop against a persistently-failing idle conversation — a
// failed POST leaves it idle in the cache, which would otherwise re-fire on
// every re-queue. Cooldown paces retries to roughly the sidebar poll cadence.
const BACKGROUND_FLUSH_COOLDOWN_MS = 5_000;
const backgroundFlushInFlight = new Set<string>();
const backgroundFlushCooldownUntil = new Map<string, number>();

// Remembers each File's successful upload so a retry reuses the server-assigned
// file_id instead of re-uploading the blob (which would orphan the prior one).
// Retries re-send the same File objects — background flush re-queues them on a
// cooldown, and any send whose post fails after an upload succeeded — so keying
// by File identity dedupes across attempts. Keyed by session too, since a File
// could be sent to more than one. WeakMap so entries vanish when the File is
// dropped from the queue/pending state.
const uploadedFileBlockCache = new WeakMap<File, Map<string, ContentBlock>>();

/**
 * Upload a file to a session and return its content block, reusing a prior
 * successful upload of the same File to the same session. Deduping here means
 * a failed post (or a later file's upload failing) doesn't re-upload files
 * that already landed when the message is retried.
 */
async function uploadFileBlock(
  sessionId: string,
  file: File,
  privateQueue = false,
  expectedQueueBinding?: string,
): Promise<ContentBlock> {
  const key = JSON.stringify([
    sessionMetadataAuthority(),
    sessionId,
    privateQueue,
    expectedQueueBinding,
  ]);
  const cached = uploadedFileBlockCache.get(file)?.get(key);
  if (cached !== undefined) return cached;
  const options = { privateQueue, expectedQueueBinding };
  const uploaded = await uploadFile(sessionId, file, options);
  const block: ContentBlock = file.type.startsWith("image/")
    ? { type: "input_image", file_id: uploaded.id, filename: uploaded.filename }
    : { type: "input_file", file_id: uploaded.id, filename: uploaded.filename };
  let bySession = uploadedFileBlockCache.get(file);
  if (bySession === undefined) {
    bySession = new Map<string, ContentBlock>();
    uploadedFileBlockCache.set(file, bySession);
  }
  bySession.set(key, block);
  return block;
}

async function uploadFileBlocks(
  sessionId: string,
  files: readonly File[],
  privateQueue = false,
  beforeUpload?: () => void,
  expectedQueueBinding?: string,
): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  // Stop at the first failure so later uploads cannot outlive a requeued send.
  for (const file of files) {
    beforeUpload?.();
    // oxlint-disable-next-line no-await-in-loop
    blocks.push(await uploadFileBlock(sessionId, file, privateQueue, expectedQueueBinding));
  }
  return blocks;
}

// Must match the message-highlight animation duration in index.css.
const FLASH_DURATION_MS = 1500;
const WORKSPACE_INVALIDATION_DEBOUNCE_MS = 750;

// A proxy can recycle long-lived SSE connections. Reconnect immediately after
// a healthy stream and back off only between consecutive failed opens.
const STREAM_RECONNECT_BASE_MS = 250;
const STREAM_RECONNECT_MAX_MS = 5_000;
export const ACTIVE_SESSION_STATUS_RECONCILE_INTERVAL_MS = 60_000;
export const ACTIVE_SESSION_STATUS_RECONCILE_TIMEOUT_MS = 15_000;
// After the stream reconnects, `reconcileActiveSessionStatus` runs once
// immediately — but a server that just restarted may not have reprocessed the
// in-flight turn's completion yet, so that read can see a stale "running" and
// leave the tab on "Working…" until the 60s periodic reconcile. These short
// catch-up delays re-read status a few times over the first ~20s so a status
// that settles right after reconnect is reflected in seconds, not up to a
// minute. Each call is guarded + idempotent (see reconcileActiveSessionStatus).
export const RECONNECT_STATUS_CATCHUP_DELAYS_MS = [3_000, 8_000, 20_000] as const;
// A reverse proxy serves 404 for the stream route for the ~10-60s a backend
// container takes to restart (upgrade, config change, re-seed bounce), so a
// 404 mid-restart must not be treated as permanent. Bound the retries instead
// of trusting them forever, so a truly deleted/invalid conversation still
// gives up rather than polling it forever.
const MAX_TRANSIENT_404_RETRIES = 10;

/**
 * Make `id` the live, active conversation and return setters bound to its entry.
 *
 * Test-only seam. Production reaches this state through `switchTo` /
 * `ensureBoundSession`, which also bind a stream and fetch a snapshot; tests
 * usually want the state without the network. Seeding through the root store
 * instead would write to the projection, which the next mirror overwrites.
 *
 * :param id: conversation to bind, or ``null`` for the landing route.
 * :param state: optional initial conversation state.
 * :returns: the entry's `(set, get)` pair, for driving `startStreamPump` and
 *     friends the way production does.
 */
export function bindConversationForTest(
  id: string | null,
  state?: Partial<ConversationState>,
): { set: Setter; get: Getter } {
  useChatStore.setState({ conversationId: id });
  conversationRegistry.setActive(id);
  if (id === null) {
    useChatStore.setState(createInitialConversationState() as Partial<ChatState>);
    return { set: setActive, get: () => useChatStore.getState() };
  }
  const entry = conversationRegistry.acquire(id);
  if (state !== undefined) entry.setState(state);
  publishActiveChat();
  return { set: entrySetter(entry), get: entryGetter(entry) };
}

/**
 * Initialize the store with the app's QueryClient. Called once at app
 * boot from `main.tsx`. Without this the store can't fetch items
 * through the cache or invalidate the conversations query when a new
 * conversation is created.
 */
function draftPersistenceScope(): string | null {
  const user = getCurrentUserId();
  const server = getTriuneServerIdentity();
  return user?.trim() && server?.trim() ? JSON.stringify([server, getBasePath(), user]) : null;
}

export function serverOwnsMessageQueue(): boolean {
  return getCachedServerInfo()?.durable_message_queue === true;
}

let waitingForQueueProbe = false;
function deferQueueFlush(): boolean {
  if (!mobileChatAllowed()) return true;
  const probe = pendingServerInfoProbe();
  if (!probe) return false;
  if (!waitingForQueueProbe) {
    waitingForQueueProbe = true;
    void probe.then(() => {
      waitingForQueueProbe = false;
      useChatStore.getState().maybeFlushQueuedHead();
      useChatStore.getState().flushBackgroundQueues();
    });
  }
  return true;
}

let waitForQueueSnapshot: ReturnType<typeof persistMessageQueue>["saved"] = () => Promise.resolve();
let admitLocal: ReturnType<typeof persistMessageQueue>["admitLocal"] | undefined;
let retainUntilSettled: ReturnType<typeof persistMessageQueue>["retainUntilSettled"] | undefined;
const queueOperations = new Map<string, Promise<void>>();
const queueRefreshes = new Map<string, Promise<void>>();
const pendingQueueRefreshes = new Set<string>();

type QueueRow = QueuedMessage & { event: { data: { content: ContentBlock[] } } };
interface QueueSnapshot {
  messages: QueuedMessage[];
  recovered: QueuedMessage[];
}

function matchesSubmission(
  pending: PendingUserMessage,
  row: { stableId?: string; pendingId?: string },
) {
  if (row.stableId && (pending.stableId || pending.itemId))
    return (pending.stableId ?? pending.itemId) === row.stableId;
  return !!row.pendingId && (pending.pendingId ?? pending.tempId) === row.pendingId;
}

async function queueRequest(
  conversationId: string,
  suffix = "",
  init?: RequestInit,
): Promise<QueueSnapshot> {
  const owner = draftPersistenceScope();
  const response = await authenticatedFetch(
    `/v1/sessions/${encodeURIComponent(conversationId)}/queued-messages${suffix}`,
    init,
  );
  if (!response.ok) throw await apiErrorFromResponse(response);
  if (owner !== draftPersistenceScope()) throw new Error("Queue identity changed");
  const { data, recovered = [] } = (await response.json()) as {
    data: QueueRow[];
    recovered?: QueueRow[];
  };
  if (owner !== draftPersistenceScope()) throw new Error("Queue identity changed");
  if (init?.method && queueRefreshes.has(conversationId)) pendingQueueRefreshes.add(conversationId);
  const decode = (message: QueueRow): QueuedMessage => ({
    ...message,
    ...(owner ? { queueOwner: owner } : {}),
    conversationId,
    serverState: "accepted",
    serverContent: message.event.data.content,
  });
  return {
    messages: data.filter((row) => !row.interrupted).map(decode),
    recovered: recovered.map((row) => ({ ...decode(row), interrupted: true, requiresRetry: true })),
  };
}

/** Keep each queued message either on the shelf or, once it was sent, in the chat. */
function showSentFromShelf(
  conversationId: string,
  messages: QueuedMessage[],
  shelf: QueuedMessage[],
): void {
  if (messages.length === 0) return;
  setterFor(conversationId)((state) => {
    const kept = state.pendingUserMessages.filter(
      (pending) => !shelf.some((row) => matchesSubmission(pending, row)),
    );
    const added = messages.filter(
      (row) => row.dispatching && !kept.some((pending) => matchesSubmission(pending, row)),
    );
    if (added.length === 0 && kept.length === state.pendingUserMessages.length) return {};
    const author = getCurrentUserId();
    return reconcileExactPendingInputs(state.blocks, state, [
      ...kept,
      ...added.map((row) => ({
        tempId: row.pendingId ?? row.queueId,
        stableId: row.stableId,
        content: row.serverContent ?? [],
        posted: true,
        sentMidTurn: true,
        createdAtS: Math.floor(Date.now() / 1000),
        author: row.author ?? author ?? undefined,
      })),
    ]);
  });
}

function applyServerQueue(conversationId: string, { messages, recovered }: QueueSnapshot): void {
  // A local FIFO and the server's private recovery shelf can coexist.
  const held = useChatStore.getState().recoveredMessages;
  const local = held.filter(
    (row) => row.conversationId !== conversationId || !row.serverState || row.recallId,
  );
  const nextHeld = [
    ...local,
    ...recovered.filter((row) => !local.some((m) => m.queueId === row.queueId)),
  ];
  if (JSON.stringify(held) !== JSON.stringify(nextHeld))
    useChatStore.setState({ recoveredMessages: nextHeld });
  if (recovered.length)
    setterFor(conversationId)((state) => ({
      pendingUserMessages: state.pendingUserMessages.filter(
        (pending) => !recovered.some((row) => matchesSubmission(pending, row)),
      ),
    }));
  if (!serverOwnsMessageQueue()) return;
  const shelf = messages.filter((row) => !row.dispatching);
  showSentFromShelf(conversationId, messages, shelf);
  const current = useChatStore.getState().queuedMessages;
  const own = current.filter((m) => m.conversationId === conversationId);
  const prior = new Map(own.map((m) => [m.stableId, m]));
  const ids = new Set([...messages, ...recovered].map((m) => m.stableId));
  const pending = own.filter((m) => m.serverState !== "accepted" && !ids.has(m.stableId));
  const next: QueuedMessage[] = [
    ...shelf.map((m) => ({
      ...m,
      ...(prior.get(m.stableId)?.queueBinding
        ? { queueBinding: prior.get(m.stableId)!.queueBinding }
        : {}),
      ...(prior.get(m.stableId)?.files ? { files: prior.get(m.stableId)!.files } : {}),
    })),
    ...pending,
  ];
  // An unchanged read must not rotate queues and trigger another refresh in every chat.
  if (JSON.stringify(next) !== JSON.stringify(own))
    useChatStore.setState({
      queuedMessages: [...current.filter((m) => m.conversationId !== conversationId), ...next],
    });
}

async function refreshServerQueue(conversationId: string): Promise<void> {
  if (isTempConvId(conversationId)) return;
  const existing = queueRefreshes.get(conversationId);
  if (existing) {
    // An idle read can predate input consumption. Coalesce later signals into one fresh read.
    pendingQueueRefreshes.add(conversationId);
    return existing;
  }
  const owner = draftPersistenceScope();
  const operation = queueRequest(conversationId)
    .then((messages) => {
      if (owner === draftPersistenceScope() && !pendingQueueRefreshes.has(conversationId)) {
        applyServerQueue(conversationId, messages);
        // A different tab may already have handed off an old local row.
        if (serverOwnsMessageQueue()) submitLocalQueue(conversationId);
      }
    })
    .catch((error) => {
      toast.error(
        `Could not refresh queued messages: ${error instanceof Error ? error.message : String(error)}`,
      );
    })
    .finally(() => {
      queueRefreshes.delete(conversationId);
      return pendingQueueRefreshes.delete(conversationId)
        ? refreshServerQueue(conversationId)
        : undefined;
    });
  queueRefreshes.set(conversationId, operation);
  return operation;
}

function queueOperation(conversationId: string, operation: () => Promise<void>): Promise<void> {
  const previous = queueOperations.get(conversationId) ?? Promise.resolve();
  const owner = draftPersistenceScope();
  const next = previous
    .catch(() => {})
    .then(async () => {
      if (owner !== draftPersistenceScope()) throw new Error("Queue identity changed");
      await operation();
    });
  queueOperations.set(conversationId, next);
  void next
    .finally(() => {
      if (queueOperations.get(conversationId) === next) queueOperations.delete(conversationId);
    })
    .catch(() => {});
  return next;
}

function queueFailure(queueId: string, error: unknown, awaitingReceipt = false): void {
  const detail = error instanceof Error ? error.message : String(error);
  useChatStore.setState((s) => ({
    queuedMessages: s.queuedMessages.map((m) =>
      m.queueId === queueId
        ? {
            ...m,
            serverState: m.serverState === "accepted" ? "accepted" : "error",
            ...(awaitingReceipt ? { awaitingReceipt: true } : {}),
            ...(error instanceof QueueTargetError ? { requiresTargetReview: true } : {}),
            requiresRetry: true,
            deliveryError: detail,
          }
        : m,
    ),
  }));
  toast.error(`Queued message needs attention: ${detail}`);
}

function acceptServerQueuedMessage(message: QueuedMessage, holdForReview = false): Promise<void> {
  const { conversationId, queueId, queueBinding } = message;
  const authority = sessionMetadataAuthority();
  setActive((s) => ({
    queuedMessages: s.queuedMessages.map((row) =>
      row.queueId === queueId
        ? { ...row, serverState: "saving", requiresRetry: holdForReview, deliveryError: undefined }
        : row,
    ),
  }));
  return queueOperation(message.conversationId, async () => {
    const owner = draftPersistenceScope();
    let posting = false;
    try {
      if (
        (!holdForReview && (!queueBinding || !owner)) ||
        (message.queueOwner !== undefined && message.queueOwner !== owner) ||
        message.requiresTargetReview ||
        (message.author && !ownSubmission(message.author))
      )
        throw new QueueTargetError(REVIEW_TARGET);
      if (message.awaitingReceipt && owner) {
        const remaining = await reconcileRestoredQueue(
          [message],
          owner,
          new AbortController().signal,
        );
        if (owner !== draftPersistenceScope()) throw new Error("Queue identity changed");
        if (!remaining.length) {
          takeOffShelf(conversationId, [message.stableId]);
          return;
        }
      }
      const snapshot = () => queryClient?.getQueryData<Session>(["session", conversationId]);
      const session =
        snapshot() ??
        (queueBinding
          ? await readQueueVerdict(
              conversationId,
              AbortSignal.timeout(ACTIVE_SESSION_STATUS_RECONCILE_TIMEOUT_MS),
            )
          : undefined);
      const check = () => {
        const context = snapshot() ?? session;
        requireQueueTarget(message, authority, queueBinding ? context : undefined);
        if (
          (context?.id && context.id !== conversationId) ||
          (queueBinding && queuedMessageForTarget(message, context).requiresTargetReview)
        )
          throw new QueueTargetError(REVIEW_TARGET);
        const current = useChatStore
          .getState()
          .queuedMessages.find((row) => row.queueId === queueId);
        if (current?.serverState !== "saving" || (current.requiresRetry && !holdForReview))
          throw new Error("Queue submission interrupted");
      };
      check();
      const fileBlocks =
        message.serverContent?.filter((b) => b.type !== "input_text") ??
        (await uploadFileBlocks(
          conversationId,
          message.files ?? [],
          true,
          check,
          queueBinding ?? undefined,
        ));
      const content: ContentBlock[] = [
        ...fileBlocks,
        ...(message.text.trim() ? [{ type: "input_text" as const, text: message.text }] : []),
      ];
      check();
      setActive((s) => ({
        queuedMessages: s.queuedMessages.map((m) =>
          m.queueId === message.queueId ? { ...m, serverContent: content } : m,
        ),
      }));
      await waitForQueueSnapshot(true);
      check();
      posting = true;
      const rows = await queueRequest(message.conversationId, "", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(queueBinding ? { "X-Triune-Expected-Queue-Binding": queueBinding } : {}),
          ...(message.hostId ? { "X-Triune-Expected-Host-Id": message.hostId } : {}),
        },
        body: JSON.stringify({
          command: message.command,
          queueId: message.queueId,
          stableId: message.stableId,
          text: message.text,
          replyDraft: message.replyDraft && {
            ...message.replyDraft,
            quotes: message.replyDraft.quotes.map((quote) => ({ ...quote, anchor: undefined })),
          },
          hostId: message.hostId,
          workspaceRoot: message.workspaceRoot,
          workspaceRevision: message.workspaceRevision,
          agentId: message.agentId,
          requiresRetry: holdForReview,
          fileMetadata:
            message.fileMetadata ??
            message.files?.map(({ name, type, lastModified }) => ({ name, type, lastModified })),
          event: { type: "message", data: { role: "user", content, stable_id: message.stableId } },
        }),
      });
      if (owner === draftPersistenceScope()) {
        setActive((s) => ({
          queuedMessages: s.queuedMessages.map((m) =>
            m.queueId === message.queueId ? { ...m, serverState: "accepted" } : m,
          ),
        }));
        applyServerQueue(message.conversationId, rows);
      }
    } catch (error) {
      if (owner !== draftPersistenceScope()) throw error;
      if (
        useChatStore
          .getState()
          .queuedMessages.some((row) => row.queueId === queueId && row.serverState === "accepted")
      )
        return;
      const review = await needsTargetReview(message, error);
      if (owner === draftPersistenceScope()) {
        const uncertain = posting && (!(error instanceof ApiError) || error.status >= 500);
        queueFailure(queueId, review ? new QueueTargetError(REVIEW_TARGET) : error, uncertain);
        if (uncertain) void refreshServerQueue(conversationId);
      }
      throw error;
    }
  });
}

/** Only local inputs that have never been submitted are eligible for automatic handoff. */
function submitLocalQueue(conversationId: string) {
  if (!mobileChatAllowed()) return;
  if (isTempConvId(conversationId)) return;
  const state = setterForState(conversationId);
  if (state && (holdsInitialDraft(state) || state.workspaceSwitching)) return;
  for (const row of useChatStore.getState().queuedMessages) {
    if (
      row.conversationId !== conversationId ||
      row.serverState ||
      row.awaitingReceipt ||
      row.requiresRetry ||
      row.requiresTargetReview ||
      row.waitingForHost
    )
      continue;
    if (reviewQueueTarget(row)) void acceptServerQueuedMessage(row).catch(() => {});
  }
}

async function restoreRecalls(owner: string) {
  try {
    const held = await readQueuedMessages(recallScope(owner));
    if (owner === draftPersistenceScope() && held.length)
      useChatStore.getState().restoreQueuedMessages(held);
  } catch (error) {
    toast.error(`Could not restore interrupted drafts: ${String(error)}`);
  }
}

export function initChatStore(client: QueryClient): void {
  stopQueuedMessagePersistence?.();
  stopQueuedMessagePersistence = null;
  waitForQueueSnapshot = () => Promise.resolve();
  admitLocal = undefined;
  retainUntilSettled = undefined;
  if (typeof indexedDB !== "undefined") {
    let previousOwner: string | null = null;
    const refreshComposerScope = () => {
      const owner = draftPersistenceScope();
      if (previousOwner !== owner) {
        useChatStore.setState({ recoveredMessages: [] });
        previousOwner = owner;
        if (owner) void restoreRecalls(owner);
      }
      initializeSessionDraftPersistence(owner, () =>
        toast.error("Composer draft could not be saved completely. Keep this draft open."),
      );
    };
    refreshComposerScope();
    const persistence = persistMessageQueue({
      store: useChatStore,
      scope: draftPersistenceScope,
      reconcile: reconcileRestoredQueue,
      beforeDraftTransfer: waitForSessionDraftSave,
      reportError: () =>
        toast.error(
          "Queued messages could not be saved on this client. Keep it open until they are sent.",
        ),
      restored: () => {
        useChatStore.getState().maybeFlushQueuedHead();
        useChatStore.getState().flushBackgroundQueues();
      },
    });
    waitForQueueSnapshot = persistence.saved;
    admitLocal = persistence.admitLocal;
    retainUntilSettled = persistence.retainUntilSettled;
    const unsubscribeIdentity = subscribeIdentity(() => {
      refreshComposerScope();
      persistence.refreshScope();
    });
    stopQueuedMessagePersistence = () => {
      unsubscribeIdentity();
      persistence.dispose();
    };
  }
  for (const timer of workspaceInvalidationTimers.values()) {
    clearTimeout(timer);
  }
  workspaceInvalidationTimers.clear();
  backgroundFlushInFlight.clear();
  backgroundFlushCooldownUntil.clear();
  // Drop every live conversation: their streams must not outlive the app (or,
  // in tests, leak into the next case).
  conversationRegistry.clear();
  // Drop this tab's held stream slots; disposed pumps release their own locks,
  // and a boot/reset starts from an empty set.
  heldStreamSlots.clear();
  // Reset the POST-ordering chains so a prior run's unresolved send can't block
  // the next one (production calls this once at boot; tests call it per case).
  // The send latch is per-conversation state now, cleared with the registry above.
  sendChains.clear();
  selectedQueueSends.clear();
  queryClient = client;
}

function scheduleWorkspaceFilesystemInvalidation(sessionId: string): void {
  if (workspaceInvalidationTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    workspaceInvalidationTimers.delete(sessionId);
    queryClient?.invalidateQueries({
      queryKey: ["workspace-changed-files", sessionId],
    });
    queryClient?.invalidateQueries({
      queryKey: ["workspace-all-files", sessionId],
    });
    queryClient?.invalidateQueries({
      queryKey: ["workspace-dir", sessionId],
    });
    queryClient?.invalidateQueries({
      queryKey: ["workspace-dir-listing", sessionId],
    });
    // Git status and comparisons read the same files; their polls are only a fallback.
    if (queryClient) void invalidateLiveWorkspaceComparisons(queryClient, sessionId);
    // Environment availability (root/home → the Files tab gate) can
    // change too: the post-switch runner reset publishes this same event
    // after closing the old agent's cached OSEnv, so an os_env-boundary
    // agent switch must refetch availability or the tab stays stale for
    // the query's 60 s staleTime. Active in AppShell, so the default
    // refetch flips the tab promptly.
    queryClient?.invalidateQueries({
      queryKey: ["workspace-environment", sessionId],
    });
  }, WORKSPACE_INVALIDATION_DEBOUNCE_MS);
  workspaceInvalidationTimers.set(sessionId, timer);
}

/**
 * First message handed off from NewChatDialog to ChatPage.
 *
 * `skill` is set when the landing composer recognised the text as an
 * invocation of one of the chosen agent's bundled skills (e.g.
 * `"/review-pr 123"`): ChatPage's auto-send then posts a
 * `slash_command` event (so the server resolves the skill) instead of
 * a plain message that would reach the agent as literal `/name` text.
 * `null` means plain text — including native-terminal sessions, where
 * the vendor CLI interprets slash commands itself.
 */
export interface PendingInitialPrompt {
  stableId?: string;
  onAccepted?: () => void;
  /** Sanitized full text the user typed, e.g. `"/review-pr 123"`. */
  text: string;
  /** Matched bundled-skill invocation, or `null` for a plain message. */
  skill: { name: string; args: string } | null;
  /** Attachments picked on the landing composer; sent with the plain
   *  first message. Skill invocations don't carry files (same as the
   *  in-session composer's slash-command path). */
  files?: File[];
}

// First-message handoff from NewChatDialog to ChatPage, keyed by the
// new conversation id. Lives outside the zustand state on purpose: it's
// a one-shot transport, not reactive render state, and writing it must
// not trigger a re-render of any subscriber. Replaces the old
// router-`location.state` handoff, which doesn't survive the embed's
// host-provided routing (the host router may not carry react-router
// state through navigate() → useLocation()). Both surfaces share this
// module-level singleton, so it works identically standalone and embedded.
const pendingInitialPrompts = new Map<string, PendingInitialPrompt>();

/**
 * Stash the first message for a freshly created conversation so ChatPage
 * can auto-send it once the session is ready. Called by NewChatDialog
 * immediately before it navigates to `/c/:conversationId`.
 *
 * @param conversationId The new conversation's id, e.g. `"conv_abc123"`.
 * @param prompt The user's first message (already sanitized by the
 *   dialog) plus its matched skill invocation, if any. Prompts with no
 *   content — empty `text` AND no `files` — are ignored so a blank
 *   prompt never queues an auto-send. An image-only draft (blank text
 *   with attachments) is real content and queues normally: the send
 *   path omits the `input_text` block for blank text, so the first
 *   message arrives as `input_image` blocks alone.
 */
export function setPendingInitialPrompt(
  conversationId: string,
  prompt: PendingInitialPrompt,
): void {
  if (!prompt.text && !prompt.files?.length) return;
  pendingInitialPrompts.set(conversationId, prompt);
}

/**
 * Read and remove the pending first message for a conversation. Read-once
 * (get + delete): the delete is what prevents a refresh/back from
 * replaying the prompt, replacing the old `navigate(..., { state: null })`
 * clear.
 *
 * @param conversationId The conversation id to consume for, e.g.
 *   `"conv_abc123"`.
 * @returns The stashed prompt, or `null` when none was set (or it was
 *   already consumed).
 */
export function consumePendingInitialPrompt(conversationId: string): PendingInitialPrompt | null {
  const prompt = pendingInitialPrompts.get(conversationId);
  if (prompt === undefined) return null;
  pendingInitialPrompts.delete(conversationId);
  return prompt;
}

const HARNESS_CATALOG_QUERY = {
  queryKey: ["harness-labels"] as const,
  queryFn: fetchHarnessCatalog,
  staleTime: 30_000,
};

/**
 * Resolve the SDK harness's declared family from the same catalog as the picker.
 * Use cached data immediately and refresh stale entries in the background.
 * Native harnesses keep their wrapper-label gate; no cache still awaits discovery.
 */
async function effortFamilyForSession(
  session: { harness?: string | null } | null | undefined,
): Promise<string | null> {
  if (queryClient === null || !session?.harness) return null;
  if (nativeCodingAgentForHarness(session.harness)) return null;
  let catalog: HarnessCatalog | undefined;
  try {
    catalog = await queryClient.ensureQueryData({
      ...HARNESS_CATALOG_QUERY,
      revalidateIfStale: true,
    });
  } catch {
    catalog = queryClient.getQueryData<HarnessCatalog>(HARNESS_CATALOG_QUERY.queryKey);
  }
  return catalog?.effortFamilies[session.harness] ?? null;
}

/**
 * Synchronous variant for the hydration path: the declared family from the
 * catalog already in cache, or ``undefined`` when no catalog has loaded yet.
 * Never awaits — the transcript must not wait on ``/v1/harnesses``. When the
 * catalog is absent it is prefetched in the background for the next lookup.
 */
function cachedEffortFamilyForSession(
  session: { harness?: string | null } | null | undefined,
): string | null | undefined {
  if (queryClient === null || !session?.harness) return null;
  if (nativeCodingAgentForHarness(session.harness)) return null;
  const catalog = queryClient.getQueryData<HarnessCatalog>(HARNESS_CATALOG_QUERY.queryKey);
  if (catalog === undefined) {
    void queryClient.prefetchQuery(HARNESS_CATALOG_QUERY);
    return undefined;
  }
  return catalog.effortFamilies[session.harness] ?? null;
}

type DirectSend = QueuedMessage & { stableId: string; queueOwner: string };

function retainDirectSend(message: DirectSend) {
  const release = retainUntilSettled?.(message);
  if (!release) throw new Error("Cannot save this message for the current account.");
  // A direct send has no shelf removal to trigger the persistence subscriber.
  setActive((state) => ({ queuedMessages: [...state.queuedMessages] }));
  return release;
}

function definiteSendRefusal(error: unknown) {
  return (
    error instanceof ApiError &&
    error.code !== "command_outcome_unknown" &&
    (error.code === HOST_OFFLINE_CODE ||
      error.code === "runner_rejected_event" ||
      (error.status >= 400 && error.status < 500 && error.status !== 408))
  );
}

function keepDirectSendForRetry(message: DirectSend, refused: boolean) {
  if (message.queueOwner !== draftPersistenceScope()) return;
  const held = {
    ...message,
    requiresRetry: true,
    awaitingReceipt: !refused,
    deliveryError: refused ? "Send failed" : "Receipt pending",
  };
  setActive((state) => ({
    queuedMessages: [held, ...state.queuedMessages.filter((row) => row.queueId !== held.queueId)],
  }));
}

/** Transfer the only copy back to the composer before releasing its reservation. */
async function restoreRefusedDirectSend(message: DirectSend) {
  const { conversationId, stableId, text, files = [], replyDraft, hostId } = message;
  if (getSessionDraft(conversationId)) {
    keepDirectSendForRetry(message, true);
    return;
  }
  const draft = { text, files, replyDraft };
  setSessionDraft(conversationId, draft);
  recordFailedSendDraft({
    ...draft,
    ...recordedTarget(message),
    hostId,
    stableId,
    conversationId,
    locallyAdmitted: true,
    serverRefused: true,
  });
  try {
    await waitForSessionDraftSave();
  } catch {
    // The composer reports a failed save. Keep the durable row for recovery.
    keepDirectSendForRetry(message, true);
  }
}

const createChatState = (get: () => ChatState): ChatState => ({
  conversationId: null,
  redirectToConversationId: null,
  blocks: [],
  pendingUserMessages: [],
  settledShellInputs: [],
  btwSidechat: null,
  queuedMessages: [],
  recoveredMessages: [],
  activeResponse: null,
  interruptRequest: null,
  interruptedResponseIds: [],
  status: "idle",
  sessionStatus: "idle",
  turnRetry: null,
  workspaceSwitching: false,
  workspaceObservation: null,
  backgroundTaskCount: 0,
  backgroundTasks: [],
  blockedOn: null,
  isNativeTerminalSession: false,
  nativeVendorOwnsModel: false,
  boundAgentId: null,
  boundAgentName: null,
  loadingConversation: false,
  conversationLoadError: null,
  sessionModelOverride: null,
  sessionReasoningEffort: null,
  sessionModelSeeded: false,
  sessionHostId: null,
  costControlModeOverride: null,
  subagentRoutingOverride: null,
  codexPlanMode: false,
  claudePermissionMode: "",
  codexApprovalMode: "",
  hasMoreHistory: false,
  loadingMoreHistory: false,
  oldestItemId: null,
  historyWindowStartPosition: null,
  historyWindowRestorePosition: null,
  transcriptCheckpoint: null,
  flashItemId: null,
  pendingComposerAttachments: [],
  streamBudgetExceeded: false,
  streamBudgetBannerDismissed: false,
  failedSendDraft: null,
  pendingRetryStableId: null,
  restoredSendDraft: null,
  sendLatchedAt: null,
  llmModel: null,
  pendingModelChange: null,
  sessionHarness: null,
  awaitingSideChatFor: null,
  sideChatToOpen: null,
  sideChatSelectionTarget: null,
  sideChatDrafts: {},
  sideChatComposers: {},
  subAgentName: null,
  contextWindow: null,
  tokensUsed: null,
  sessionCostUsd: null,
  sessionUsageByModel: null,
  gitBranch: null,
  todos: [],
  codexModelOptions: [],
  terminalPending: false,
  runnerLaunchedAt: null,
  viewers: [],
  sandboxStatus: null,
  sandboxActionDismissed: null,
  startupPending: false,
  hasStartupInputReceipts: false,
  mcpStartup: null,
  mcpStartupLaunch: { pending: false, dismissed: false },
  abortController: null,
  historyGeneration: 0,

  enqueueMessage: (
    text,
    files,
    replyDraft,
    targetId,
    onAdmitted,
    sourceDraftRevision,
  ): void | Promise<boolean> => {
    const target = queueTarget(get, targetId);
    if (target === null) return;
    const { conversationId, boundAgentId, sessionHarness, startupPending } = target.state;
    if (conversationId === null) return;
    // Child wakes also populate startup inputs. Only the initial launch bypasses the shelf.
    if (
      startupPending &&
      boundAgentId &&
      !target.state.activeResponse &&
      !target.state.queuedMessages.some((message) => message.conversationId === conversationId) &&
      !target.state.blocks.some((block) => block.type === "text_done") &&
      !queryClient?.getQueryData<Session>(["session", conversationId])?.activeResponseId &&
      !isCompactControl(sessionHarness, text, files)
    ) {
      return get()
        .send(text, boundAgentId, files, {
          replyDraft,
          pinnedConversationId: conversationId,
          onAdmitted,
          onAccepted: onAdmitted,
          sourceDraftRevision,
          onQueued: onAdmitted,
        })
        .then(() => false);
    }
    const context = queuedWorkspaceContext(conversationId);
    // Retrying a failed queue POST must address the same server entry even if
    // its acknowledgement was lost. Edited input is a separate submission.
    const rejected =
      serverOwnsMessageQueue() &&
      get().queuedMessages.find(
        (row) =>
          row.conversationId === conversationId &&
          row.serverState === "error" &&
          !row.requiresTargetReview &&
          row.queueOwner === context.queueOwner &&
          row.queueBinding === context.queueBinding &&
          row.agentId === (boundAgentId ?? undefined) &&
          row.hostId === context.hostId &&
          row.workspaceRoot === context.workspaceRoot &&
          row.workspaceRevision === context.workspaceRevision &&
          sameInputPayload(row, text, files, replyDraft),
      );
    if (rejected) {
      return acceptServerQueuedMessage(rejected).then(
        () => true,
        () => false,
      );
    }
    const queueId = `q_${randomUUID()}`;
    const retry = target.state.restoredSendDraft;
    const stableId =
      retry &&
      retry.stableId === target.state.pendingRetryStableId &&
      sameInputPayload(retry, text, files, replyDraft)
        ? retry.stableId
        : randomUUID().replace(/-/g, "");
    const message: QueuedMessage = {
      queueId,
      ...context,
      ...(sourceDraftRevision ? { sourceDraftRevision } : {}),
      ...(retry?.stableId === stableId ? recordedTarget(retry) : {}),
      ...(retry?.stableId === stableId && retry.hostId ? { hostId: retry.hostId } : {}),
      text,
      ...(isCompactControl(sessionHarness, text, files) ? { command: "compact" as const } : {}),
      stableId,
      conversationId,
      ...(boundAgentId !== null ? { agentId: boundAgentId } : {}),
      ...(files && files.length > 0 ? { files } : {}),
      ...(replyDraft ? { replyDraft } : {}),
    };
    const canSubmitToServer =
      serverOwnsMessageQueue() && !isTempConvId(conversationId) && !holdsInitialDraft(target.state);
    const owner = draftPersistenceScope();
    if (onAdmitted && !canSubmitToServer) {
      const admission = owner && admitLocal ? admitLocal(message) : Promise.resolve(false);
      return admission.then((saved) => {
        if (!saved || owner !== draftPersistenceScope()) {
          toast.error("Message could not be accepted. Your draft is still here.");
          return false;
        }
        rememberQuoteAnchors(conversationId, stableId, text, replyDraft);
        const current = queueTarget(get, conversationId);
        if (current && current.state.restoredSendDraft === retry)
          current.write({ pendingRetryStableId: null, restoredSendDraft: null });
        onAdmitted();
        if (current && hasRetainedBusyTurn(current.state)) scheduleTurnStatusCheck(conversationId);
        get().maybeFlushQueuedHead(conversationId);
        return true;
      });
    }
    rememberQuoteAnchors(conversationId, stableId, text, replyDraft);
    target.write((s) => ({
      // Queueing consumes the composer like a send does: a restored failed
      // send is no longer what the composer holds, and the queued message
      // carries its own id, so neither the tracker nor the retry id may
      // outlive this submission.
      pendingRetryStableId: null,
      restoredSendDraft: null,
      queuedMessages: [...s.queuedMessages, message],
    }));
    // Let the composer accept the next edit while uploads or earlier rows are pending.
    const backup =
      owner && retainUntilSettled
        ? waitForQueueSnapshot().then(
            () => {
              if (owner !== draftPersistenceScope()) return false;
              onAdmitted?.();
              return true;
            },
            () => false, // Persistence reports the failure. A server receipt still suffices.
          )
        : undefined;
    // A message queued while the agent is idle (a race where the send routed
    // to the queue but the turn had already ended) would otherwise wait for an
    // idle edge that never comes — flush now.
    const queued = get().queuedMessages.find((m) => m.queueId === queueId);
    if (queued && hasRetainedBusyTurn(target.state)) scheduleTurnStatusCheck(conversationId);
    if (queued && canSubmitToServer) {
      return acceptServerQueuedMessage(queued).then(
        async () => {
          if (!(await backup)) onAdmitted?.();
          return true;
        },
        async () => {
          await backup;
          return false;
        },
      );
    }
    get().maybeFlushQueuedHead(targetId);
    return backup;
  },

  deleteQueuedMessage: async (queueId, loaded) => {
    const message = [...get().queuedMessages, ...get().recoveredMessages].find(
      (m) => m.queueId === queueId,
    );
    if (!message) return false;
    if (message.interrupted && !message.serverState) {
      setActive((s) => ({
        recoveredMessages: s.recoveredMessages.filter((m) => m.queueId !== queueId),
      }));
      return true;
    }
    if (
      (message.interrupted || (serverOwnsMessageQueue() && message.serverState)) &&
      !isTempConvId(message.conversationId)
    ) {
      try {
        await queueOperation(message.conversationId, async () => {
          const owner = draftPersistenceScope();
          if (message.queueOwner && message.queueOwner !== owner)
            throw new Error("Queue identity changed");
          if (!message.interrupted && !get().queuedMessages.some((row) => row.queueId === queueId))
            throw new Error("Queued message already left the queue");
          const recallId =
            message.recallId ??
            (message.interrupted && loaded ? randomUUID().replace(/-/g, "") : undefined);
          const scope =
            recallId && owner && typeof indexedDB !== "undefined" ? recallScope(owner) : null;
          if (recallId && !message.recallId) {
            const held = { ...message, recallId, files: loaded!.files };
            if (scope) await writeQueuedMessages(scope, [held], []);
            if (owner !== draftPersistenceScope()) throw new Error("Queue identity changed");
            get().restoreQueuedMessages([held]);
          }
          const forget = async () => {
            if (!recallId) return true;
            const claimed = !scope || (await finishRecall(scope, recallId));
            setActive((s) => ({
              recoveredMessages: s.recoveredMessages.filter((m) => m.recallId !== recallId),
            }));
            return claimed;
          };
          const remove = () =>
            queueRequest(
              message.conversationId,
              `/${encodeURIComponent(queueId)}` + (recallId ? `?recall_id=${recallId}` : ""),
              { method: "DELETE" },
            );
          let rows: QueueSnapshot;
          try {
            rows = await remove().catch((error) => {
              if (
                !recallId ||
                owner !== draftPersistenceScope() ||
                (error instanceof ApiError && error.status < 500)
              )
                throw error;
              return remove();
            });
          } catch (error) {
            if (error instanceof ApiError && error.status === 409) await forget();
            throw error;
          }
          if (!(await forget())) throw new Error("Another tab already recalled this draft");
          if (owner !== draftPersistenceScope()) throw new Error("Queue identity changed");
          if (!message.interrupted)
            setActive({
              queuedMessages: get().queuedMessages.filter((m) => m.queueId !== queueId),
            });
          applyServerQueue(message.conversationId, rows);
        });
        return true;
      } catch (error) {
        if (message.interrupted) void refreshServerQueue(message.conversationId);
        queueFailure(queueId, error);
        return false;
      }
    }
    setActive((s) => ({ queuedMessages: s.queuedMessages.filter((m) => m.queueId !== queueId) }));
    return true;
  },

  loadQueuedMessageDraft: async (queueId) => {
    const owner = draftPersistenceScope();
    const message = [...get().queuedMessages, ...get().recoveredMessages].find(
      (m) => m.queueId === queueId,
    );
    if (!message) return undefined;
    let files = message.files ?? [];
    if (!files.length && message.serverContent) {
      const blocks = message.serverContent.filter((b) => b.type !== "input_text");
      files = await Promise.all(
        blocks.map(async (block, i) => {
          const resource = block as { file_id?: string; filename?: string };
          if (!resource.file_id) throw new Error("Queued attachment unavailable");
          const response = await authenticatedFetch(
            `/v1/sessions/${encodeURIComponent(message.conversationId)}/resources/files/${encodeURIComponent(resource.file_id)}/content`,
          );
          if (!response.ok) throw await apiErrorFromResponse(response);
          const blob = await response.blob();
          const metadata = message.fileMetadata?.[i];
          return new File([blob], metadata?.name ?? resource.filename ?? "attachment", {
            type: metadata?.type ?? blob.type,
            lastModified: metadata?.lastModified,
          });
        }),
      );
    }
    if (owner !== draftPersistenceScope()) return undefined;
    if (message.interrupted && !get().recoveredMessages.some((row) => row.queueId === queueId))
      return undefined;
    const { conversationId, stableId, replyDraft } = message;
    if (!replyDraft || !stableId) return { text: message.text, replyDraft, files };
    const quotes = replyDraft.quotes.map((quote, index) => {
      if (quote.source || quote.anchor) return quote;
      const itemId = quoteAnchor(conversationId, [stableId], index);
      return itemId ? { ...quote, anchor: { conversationId, itemId } } : quote;
    });
    return { text: message.text, replyDraft: { ...replyDraft, quotes }, files };
  },

  dequeueMessage: (queueId) => {
    if (
      !serverOwnsMessageQueue() &&
      get().queuedMessages.some((row) => row.queueId === queueId && row.serverState)
    )
      return;
    if (serverOwnsMessageQueue()) {
      void get().deleteQueuedMessage(queueId);
      return;
    }
    setActive((s) => ({
      queuedMessages: s.queuedMessages.filter((m) => m.queueId !== queueId),
    }));
  },

  releaseHostHeldMessages: (conversationId) => {
    setActive((s) => {
      if (!s.queuedMessages.some((m) => m.conversationId === conversationId && m.waitingForHost)) {
        return {};
      }
      return {
        queuedMessages: s.queuedMessages.map((m) =>
          m.conversationId === conversationId && m.waitingForHost
            ? { ...m, waitingForHost: false }
            : m,
        ),
      };
    });
  },

  reorderQueuedMessage: (queueId, beforeQueueId) => {
    const message = get().queuedMessages.find((m) => m.queueId === queueId);
    if (message?.serverState && serverOwnsMessageQueue()) {
      void queueOperation(message.conversationId, async () => {
        applyServerQueue(
          message.conversationId,
          await queueRequest(message.conversationId, `/${encodeURIComponent(queueId)}/move`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ beforeQueueId }),
          }),
        );
      }).catch((error) => queueFailure(queueId, error));
      return;
    }
    setActive((s) => {
      const moved = s.queuedMessages.find((m) => m.queueId === queueId);
      if (moved === undefined || queueId === beforeQueueId) return {};
      const conversationId = moved.conversationId;

      // Reorder only within this conversation's messages, in their current
      // relative order, then drop `moved` before its target (or at the end).
      const own = s.queuedMessages.filter((m) => m.conversationId === conversationId);
      const without = own.filter((m) => m.queueId !== queueId);
      const at =
        beforeQueueId === null
          ? without.length
          : without.findIndex((m) => m.queueId === beforeQueueId);
      if (at === -1) return {}; // target isn't in this conversation — no-op
      const reordered = [...without.slice(0, at), moved, ...without.slice(at)];
      if (reordered.every((m, i) => m.queueId === own[i]?.queueId)) return {}; // unchanged

      // Refill this conversation's slots (their absolute positions in the flat
      // array) with the reordered run; other conversations' entries stay put.
      let next = 0;
      return {
        queuedMessages: s.queuedMessages.map((m) =>
          m.conversationId === conversationId ? reordered[next++]! : m,
        ),
      };
    });
  },

  steerMessage: (queueId) => {
    if (deferQueueFlush()) return;
    const s = get();
    const target = s.queuedMessages.find((m) => m.queueId === queueId);
    const agentId = target?.agentId ?? s.boundAgentId;
    if (target === undefined || agentId === null) return;
    if (target.command === "compact" && rejectBusyCompact(target.conversationId)) return;
    if (serverOwnsMessageQueue()) {
      const current = setterForState(target.conversationId);
      if (current && (holdsInitialDraft(current) || current.workspaceSwitching)) return;
      if (!reviewQueueTarget(target)) return;
      const owner = draftPersistenceScope();
      const accepted = () =>
        owner === draftPersistenceScope() &&
        get().queuedMessages.some(
          (row) => row.queueId === queueId && row.serverState === "accepted",
        );
      // Send now can be requested while the original queue upload is still pending.
      const prepare =
        target.serverState === "saving"
          ? (queueOperations.get(target.conversationId) ?? Promise.resolve())
          : target.serverState === "accepted"
            ? Promise.resolve()
            : acceptServerQueuedMessage(target);
      void prepare
        .then(() =>
          queueOperation(target.conversationId, async () => {
            // Retry of a failed enqueue ends with FIFO acceptance. Only an
            // already server-held failure needs /send to release its hold.
            if (target.requiresRetry && target.serverState !== "accepted") return;
            if (!accepted() || !reviewQueueTarget(target)) return;
            applyServerQueue(
              target.conversationId,
              await queueRequest(target.conversationId, `/${encodeURIComponent(queueId)}/send`, {
                method: "POST",
              }),
            );
          }),
        )
        .catch((error) => {
          if (accepted()) queueFailure(queueId, error);
        });
      return;
    }
    if (target.serverState) return;

    // Nothing can be steered past a first message still held for startup; it stays queued.
    const targetState = setterForState(target.conversationId);
    if (targetState !== null && (holdsInitialDraft(targetState) || targetState.workspaceSwitching))
      return;
    if (!reviewQueueTarget(target)) return;
    // send rechecks the receipt after reserving the row and verifying its destination.
    const options = queuedSendOptions(target);
    const release = retainUntilSettled?.(target);
    if (target.command !== "compact") {
      let sends = selectedQueueSends.get(target.conversationId);
      if (!sends) selectedQueueSends.set(target.conversationId, (sends = new Map()));
      sends.set(options.stableId, {
        message: target,
        previousResponseId: targetState?.activeResponse?.responseId ?? null,
        responseId: null,
      });
    }
    // Reserve before removal: synchronous subscribers may attempt another flush.
    setActive({ queuedMessages: s.queuedMessages.filter((m) => m.queueId !== queueId) });
    void s.send(target.text, agentId, target.files, options)?.finally(release);
  },

  steerAllQueuedMessages: (conversationId) => {
    if (deferQueueFlush()) return;
    const s = get();
    const own = s.queuedMessages.filter((m) => m.conversationId === conversationId);
    if (own.length === 0) return;
    if (serverOwnsMessageQueue()) {
      for (const m of own) get().steerMessage(m.queueId);
      return;
    }
    if (own.some((row) => row.serverState || row.awaitingReceipt)) return;
    const state = setterForState(conversationId);
    if (state !== null && (holdsInitialDraft(state) || state.workspaceSwitching)) return;
    // When the first one will be held for startup, the rest stay queued behind it.
    if (state !== null && wouldHoldSend(state)) {
      s.steerMessage(own[0]!.queueId);
      return;
    }
    // SDK buffers compact; Pi interrupts and Codex requires idle.
    // Drain their prefix first so compaction cannot interrupt those messages.
    const compactIndex =
      setterForState(conversationId)?.sessionHarness === "claude-sdk"
        ? -1
        : own.findIndex((m) => m.command === "compact");
    if (compactIndex === 0) {
      s.steerMessage(own[0]!.queueId);
      return;
    }
    const batch = compactIndex < 0 ? own : own.slice(0, compactIndex);
    if (batch.some((m) => (m.agentId ?? s.boundAgentId) === null)) return;
    if (!batch.every((message) => reviewQueueTarget(message))) return;
    const batchOrder = new Map(batch.map((m, index) => [m.queueId, index]));
    const releases = batch.map((message) => retainUntilSettled?.(message));
    // Remove BEFORE the POSTs so a concurrent flush can't also send one.
    setActive({
      queuedMessages: s.queuedMessages.filter((m) => !batchOrder.has(m.queueId)),
    });
    for (const [index, m] of batch.entries()) {
      const agentId = m.agentId ?? s.boundAgentId;
      if (agentId === null) continue;
      void s
        .send(m.text, agentId, m.files, queuedSendOptions(m, batchOrder))
        ?.finally(releases[index]);
    }
  },

  clearQueuedMessages: (conversationId) => {
    const removed = get().queuedMessages.filter((m) => m.conversationId === conversationId);
    if (removed.length === 0) return removed;
    setActive((s) => ({
      queuedMessages: s.queuedMessages.filter((m) => m.conversationId !== conversationId),
    }));
    return removed;
  },

  restoreQueuedMessages: (rows) => {
    const held = rows.filter((row) => row.interrupted);
    if (held.length) {
      setActive((s) => ({
        recoveredMessages: [
          ...held,
          ...s.recoveredMessages.filter((row) => !held.some((m) => m.queueId === row.queueId)),
        ],
      }));
    }
    const messages = held.length ? rows.filter((row) => !row.interrupted) : rows;
    const conversationId = messages[0]?.conversationId;
    if (conversationId === undefined) return;
    setActive((s) => {
      const at = s.queuedMessages.findIndex((m) => m.conversationId === conversationId);
      const index = at === -1 ? s.queuedMessages.length : at;
      return {
        queuedMessages: [
          ...s.queuedMessages.slice(0, index),
          ...messages,
          ...s.queuedMessages.slice(index),
        ],
      };
    });
    // Typing won a race with a successful Edit deletion. Return the original
    // server attachment references as a held draft, never as a runnable input.
    if (serverOwnsMessageQueue()) {
      for (const message of messages) {
        if (
          message.serverContent &&
          !message.serverState &&
          message.requiresRetry &&
          !message.awaitingReceipt
        )
          void acceptServerQueuedMessage(message, true).catch(() => {});
      }
    }
    // Re-arm the side-chat watcher that dropped this queue when it emptied.
    get().maybeFlushQueuedHead(conversationId);
  },

  maybeFlushQueuedHead: (targetId) => {
    if (deferQueueFlush()) return;
    if (serverOwnsMessageQueue()) {
      const id = targetId ?? get().conversationId;
      const own = get().queuedMessages.filter((row) => row.conversationId === id);
      if (id && (!own.length || own.some((row) => !row.serverState && !row.requiresRetry)))
        void refreshServerQueue(id);
      return;
    }
    const target = queueTarget(get, targetId);
    if (target === null) return;
    const s = target.state;
    if (targetId !== undefined && targetId !== get().conversationId) {
      watchEntryQueue(targetId);
    }
    // Flush once the agent loop is free to take a turn. `waiting` is NOT busy:
    // the turn already ended and only background work (background shells /
    // sub-agents) outlives it, so the server accepts a new turn immediately —
    // mirror `shouldQueueSend`. Only the local send lifecycle (`streaming`) and
    // an actively `running` turn gate the flush. No agent → nothing to send to.
    if (
      s.conversationId === null ||
      s.boundAgentId === null ||
      selectedQueueSends.has(s.conversationId) ||
      s.sessionStatus === "running" ||
      s.loadingConversation ||
      s.workspaceSwitching ||
      holdsInitialDraft(s)
    ) {
      return;
    }
    const snapshot = queryClient?.getQueryData<Session>(["session", s.conversationId]);
    // A cold projection can still be idle after the session read confirms a running turn.
    if (queueBlockedBySnapshot(s, snapshot)) {
      if (s.queuedMessages.some((m) => m.conversationId === s.conversationId))
        scheduleTurnStatusCheck(s.conversationId);
      return;
    }
    if (s.status === "streaming") {
      // The queue waits for a send's latch (one message per turn), but a stranded latch
      // waits forever: clear it so the composer stops queueing too and drain below.
      // `flushBackgroundQueues` drives queues not drained here off server status.
      if (!sendLatchIsStranded(s)) return;
      // The stranded send still holds this conversation's chain link, so the
      // drain below would park on it for another SEND_CHAIN_MAX_WAIT_MS. Same
      // evidence, same conclusion: drop the link too. If that send ever does
      // settle, its `release` only clears an entry it still owns, so a fresh
      // chain started here is safe.
      sendChains.delete(s.conversationId);
      // Clear the latch on THIS conversation's entry only, alongside its status.
      target.write({ status: "idle", sendLatchedAt: null });
    }
    // Flush the FIRST message OF THE BOUND CONVERSATION (FIFO within it), not
    // the global array head. The queue is one flat array across conversations,
    // so an undrained message from another conversation can sit at index 0; a
    // head-only guard would let it block this conversation's messages forever.
    const head = s.queuedMessages.find((m) => m.conversationId === s.conversationId);
    if (
      head === undefined ||
      head.serverState ||
      head.awaitingReceipt ||
      head.requiresRetry ||
      head.waitingForHost
    )
      return;
    if (!reviewQueueTarget(head, snapshot)) return;
    // Remove it BEFORE the POST so a re-entrant flush can't double-send.
    const release = retainUntilSettled?.(head);
    target.write({ queuedMessages: s.queuedMessages.filter((m) => m.queueId !== head.queueId) });
    void s
      .send(head.text, head.agentId ?? s.boundAgentId, head.files, queuedSendOptions(head))
      ?.finally(release);
  },

  flushBackgroundQueues: () => {
    if (deferQueueFlush()) return;
    const s = get();
    if (serverOwnsMessageQueue()) {
      for (const id of new Set(s.queuedMessages.map((m) => m.conversationId))) {
        void refreshServerQueue(id);
      }
      return;
    }
    if (queryClient === null || s.queuedMessages.length === 0) return;

    // Conversations (other than the active one) that have a queued message.
    // The active conversation and watched side chats are owned by maybeFlushQueuedHead.
    const candidateIds = new Set(
      s.queuedMessages
        .map((m) => m.conversationId)
        .filter((id) => id !== s.conversationId && !entryDrainedQueues.has(id)),
    );
    if (candidateIds.size === 0) return;

    // Per-conversation status from the sidebar cache (kept live by the WS
    // /v1/sessions/updates overlay + poll), so we can tell whether a
    // navigated-away conversation is idle without its SSE stream. A conversation
    // scrolled past the loaded pages has no row here → treated as not-idle and
    // left for the foreground flush when the user navigates back to it.
    const statusById = new Map<string, string | undefined>();
    const contextById = new Map<string, QueueContext>();
    for (const [, data] of queryClient.getQueriesData<ConversationsInfiniteData>({
      queryKey: ["conversations"],
    })) {
      for (const page of data?.pages ?? []) {
        for (const row of page.data) {
          if (candidateIds.has(row.id) && !statusById.has(row.id)) {
            statusById.set(
              row.id,
              row.workspace_switching ? "switching" : (row.activity?.own_status ?? row.status),
            );
            contextById.set(row.id, {
              hostId: row.host_id,
              workspace: row.workspace,
              workspaceRevision: row.workspace_revision,
              queueBinding: readQueueBinding(
                "queue_binding" in row ? row.queue_binding : undefined,
              ),
            });
          }
        }
      }
    }

    // One message per idle conversation per call: POSTing makes it busy, so the
    // next idle (via WS/poll) triggers this again for the next message (FIFO).
    const now = Date.now();
    for (const conversationId of candidateIds) {
      if (selectedQueueSends.has(conversationId)) continue;
      if (statusById.get(conversationId) !== "idle") continue;
      // The sidebar can still say idle while a compact control starts.
      const local = setterForState(conversationId);
      if (local !== null && (holdsInitialDraft(local) || local.workspaceSwitching)) continue;
      if (
        local?.sessionHarness === "codex-native" ||
        local?.sessionHarness === "claude-sdk" ||
        local?.sessionHarness === "pi-native"
      ) {
        if (local.sessionStatus === "running") continue;
        if (local.status === "streaming") {
          if (!sendLatchIsStranded(local)) continue;
          // Recover the same stranded send state as the foreground flush.
          sendChains.delete(conversationId);
          setterFor(conversationId)({ status: "idle", sendLatchedAt: null });
        }
      }
      // Skip a conversation mid-POST or in its post-failure cooldown so a
      // persistent failure can't spin this into a tight retry loop (the effect
      // re-fires on every re-queue, and a failed POST leaves the row idle).
      if (backgroundFlushInFlight.has(conversationId)) continue;
      const cooldownUntil = backgroundFlushCooldownUntil.get(conversationId);
      if (cooldownUntil !== undefined && cooldownUntil > now) continue;
      const head = get().queuedMessages.find((m) => m.conversationId === conversationId);
      if (
        head === undefined ||
        head.serverState ||
        head.awaitingReceipt ||
        head.requiresRetry ||
        head.waitingForHost
      )
        continue;
      if (!reviewQueueTarget(head, contextById.get(conversationId))) continue;
      const compactAgentId = head.agentId ?? local?.boundAgentId;
      if (head.command === "compact" && !compactAgentId) continue;

      // Remove BEFORE the work starts so a re-entrant trigger can't double-send.
      backgroundFlushInFlight.add(conversationId);
      const release = retainUntilSettled?.(head);
      setActive((st) => ({
        queuedMessages: st.queuedMessages.filter((m) => m.queueId !== head.queueId),
      }));
      if (head.command === "compact") {
        conversationRegistry.acquire(conversationId);
        void s.send(head.text, compactAgentId!, head.files, queuedSendOptions(head)).finally(() => {
          release?.();
          backgroundFlushInFlight.delete(conversationId);
        });
        continue;
      }
      // Join the SAME send chain the foreground path uses for this
      // conversation. A queued message can hand off from the foreground flush
      // (send() → its chain) to here the moment the user navigates away, and
      // the two POST paths would otherwise race — a background postEvent could
      // overtake a foreground send() still awaiting its chain slot, delivering
      // out of FIFO order. Taking a slot here (wait before the upload/post,
      // release in finally) serializes every POST to this conversation across
      // both paths through one ordering primitive.
      const { waitForPrior, releaseSend } = enterSendChain(conversationId);
      const authority = sessionMetadataAuthority();
      // Upload any attachments, then post the message referencing their
      // server-assigned file_ids — the same two-phase sequence send() runs
      // (no combined endpoint exists: /resources/files stores the blob and
      // returns an id, /events posts a message that points at that id). Both
      // awaits sit under the one in-flight guard and the one catch, so a
      // failure in either phase re-queues and backs off together.
      //
      // No optimistic bubble — we're not viewing this conversation; it
      // re-hydrates from the snapshot on return. On failure re-queue at the
      // head (preserving this conversation's FIFO order) and set a cooldown so
      // the next trigger backs off instead of hammering a failing runner.
      void (async () => {
        await waitForPrior();
        if (retainUntilSettled) await waitForQueueSnapshot();
        const context = contextById.get(conversationId);
        const verified = await verifyLegacyQueue(head, authority, context);
        const check = () => requireQueueTarget(head, authority, verified);
        check();
        // Reuse prior successful uploads so cooldown-paced retries do not
        // orphan blobs that already landed.
        const fileBlocks =
          head.serverContent?.filter((block) => block.type !== "input_text") ??
          (await uploadFileBlocks(
            conversationId,
            head.files ?? [],
            !!head.queueBinding,
            check,
            head.queueBinding ?? undefined,
          ));
        check();
        const content: ContentBlock[] = [
          ...fileBlocks,
          ...(head.text.trim() ? [{ type: "input_text" as const, text: head.text }] : []),
        ];
        const result = await postEvent(
          conversationId,
          { type: "message", data: { role: "user", content, stable_id: head.stableId } },
          { expectedHostId: head.hostId, expectedQueueBinding: head.queueBinding ?? undefined },
        );
        if (result.denied) throw new ApiError("Message denied. Review before sending.", 403, null);
        if (!result.queued) throw new Error("The server did not acknowledge this message.");
      })()
        .catch(async (error) => {
          if (authority !== sessionMetadataAuthority()) return;
          const refused = error instanceof ApiError && [401, 403, 404, 409].includes(error.status);
          if (
            head.queueBinding &&
            !refused &&
            head.stableId &&
            (await waitsForAgent(conversationId, head.stableId))
          )
            return;
          if (authority !== sessionMetadataAuthority()) return;
          const review = await needsTargetReview(head, error);
          if (authority !== sessionMetadataAuthority()) return;
          const retry = review
            ? holdForTargetReview(head)
            : refused || head.queueBinding
              ? {
                  ...head,
                  requiresRetry: true,
                  deliveryError: "Review before retrying.",
                }
              : head;
          backgroundFlushCooldownUntil.set(
            conversationId,
            Date.now() + BACKGROUND_FLUSH_COOLDOWN_MS,
          );
          setActive((st) => {
            const idx = st.queuedMessages.findIndex((m) => m.conversationId === conversationId);
            const at = idx === -1 ? st.queuedMessages.length : idx;
            return {
              queuedMessages: [
                ...st.queuedMessages.slice(0, at),
                retry,
                ...st.queuedMessages.slice(at),
              ],
            };
          });
        })
        .finally(() => {
          release?.();
          backgroundFlushInFlight.delete(conversationId);
          // Hand the chain to the next POST (foreground or background) so it
          // can start its own network work in submission order.
          releaseSend();
        });
    }
  },

  clearSideChatToOpen: () => {
    useChatStore.setState({ sideChatToOpen: null });
  },
  openSideChatWithDraft: (childSessionId, draft, parentId) => {
    useChatStore.setState((s) => ({
      sideChatToOpen: { childId: childSessionId, parentId },
      sideChatDrafts: draft ? { ...s.sideChatDrafts, [childSessionId]: draft } : s.sideChatDrafts,
    }));
  },
  updateSideChatComposer: (childSessionId, mutate) => {
    useChatStore.setState((s) => ({
      sideChatComposers: {
        ...s.sideChatComposers,
        [childSessionId]: mutate(s.sideChatComposers[childSessionId] ?? EMPTY_SIDE_CHAT_COMPOSER),
      },
    }));
  },
  clearSideChatComposer: (childSessionId) => {
    useChatStore.setState((s) => {
      if (!(childSessionId in s.sideChatComposers)) return {};
      return {
        sideChatComposers: Object.fromEntries(
          Object.entries(s.sideChatComposers).filter(([key]) => key !== childSessionId),
        ),
      };
    });
  },
  clearSideChatDraft: (childSessionId) => {
    useChatStore.setState((s) => {
      if (!(childSessionId in s.sideChatDrafts)) return {};
      return {
        sideChatDrafts: Object.fromEntries(
          Object.entries(s.sideChatDrafts).filter(([key]) => key !== childSessionId),
        ),
      };
    });
  },
  setWorkspaceSwitching: (sessionId, switching, observation = { order: nextWorkspaceOrder() }) => {
    setterFor(sessionId)((state) => workspacePatch(state, switching, observation));
  },
  send: async (text, agentId, files, opts) => {
    if (!agentId) {
      throw new Error("chatStore.send: no agentId");
    }
    // Target session: an explicit pin (navigate-first background POST) overrides
    // the visible conversation, so a send whose session was created while the
    // user moved to another chat still lands on the right one, not the one on
    // screen. `pinnedSetter` routes every write for this send there.
    const pinnedId = opts?.pinnedConversationId ?? null;
    const pinnedSetter: typeof setActive = pinnedId === null ? setActive : setterFor(pinnedId);
    const pinnedState = pinnedId === null ? get() : setterForState(pinnedId);
    const retryId = pinnedState?.pendingRetryStableId ?? null;
    const restoredDraft = pinnedState?.restoredSendDraft ?? null;
    // Submitting consumes what the composer held, a restored failed send
    // included: drop its tracker too, or delivery evidence for that send could
    // later retract a NEW draft that merely repeats the same text.
    if (retryId !== null || restoredDraft !== null) {
      pinnedSetter({ pendingRetryStableId: null, restoredSendDraft: null });
    }
    // A restored failed send keeps its stable id only when resent untouched:
    // the server persists a web send under that id and dedupes a repeat, so an
    // edited body under the old id would run without ever being persisted.
    const reusableRetryId =
      retryId !== null &&
      restoredSendDraftUnchanged(restoredDraft, retryId, text, files, opts?.replyDraft)
        ? retryId
        : null;
    // An untouched retry of a send the server refused goes out under the id of
    // an item the transcript already holds, so that item cannot prove THIS
    // attempt was delivered: the refusal stands until a live acknowledgement.
    const retriesRefusedSend =
      reusableRetryId !== null &&
      restoredDraft !== null &&
      restoredDraft.stableId === reusableRetryId &&
      restoredDraft.serverRefused === true;
    const initialStableId = opts?.reusePendingTempId
      ? pinnedState?.pendingUserMessages.find(
          (message) => message.tempId === opts.reusePendingTempId,
        )?.stableId
      : undefined;
    const stableId =
      opts?.stableId ?? initialStableId ?? reusableRetryId ?? randomUUID().replace(/-/g, "");
    const submitConversationId = pinnedId ?? get().conversationId;
    const expectedHostId =
      opts?.expectedHostId ??
      (restoredDraft?.stableId === stableId ? restoredDraft.hostId : undefined) ??
      (submitConversationId ? queuedWorkspaceContext(submitConversationId).hostId : undefined);
    const authority = sessionMetadataAuthority();
    const previous =
      opts?.queuedInput ?? (restoredDraft?.stableId === stableId ? restoredDraft : undefined);
    const captured = previous
      ? recordedTarget(previous)
      : captureQueueTarget(queryClient?.getQueryData<Session>(["session", submitConversationId]));
    const binding = { ...captured, ...(expectedHostId ? { hostId: expectedHostId } : {}) };
    const expectedQueueBinding = captured.queueBinding ?? undefined;
    rememberQuoteAnchors(pinnedId ?? get().conversationId, stableId, text, opts?.replyDraft);
    // Sending while a response is already streaming is allowed — the
    // session API queues item-typed events and the server delivers them
    // into the running task's inbox. Keep `activeResponse` untouched in
    // that case so the in-flight bubble keeps its "streaming" lifecycle
    // until its own `response.completed` arrives.
    //
    // `reusePendingTempId` is the navigate-first first turn: the entry was
    // pre-set to "streaming" by `beginLocalConversation` (for the create-window
    // shimmer) but has no `sendLatchedAt`. Treat it as NOT-already-streaming so
    // this send arms the latch and owns the failure-settle — otherwise a failed
    // first turn would strand the conversation in "streaming" with no watchdog.
    // A codex `/side` command is forked into its own side chat: it gets no
    // bubble here, and this session must not latch into "Working…" either —
    // nothing runs here, so nothing would ever arrive to clear it.
    // Only the native-fork harness (Codex) routes `/side` through `send` as
    // plaintext — the runner forks in-process. Generic harnesses intercept
    // `/side` in the composer and call the server side-chat endpoint instead, so
    // their `/side` text never reaches `send`.
    const opensSideChat =
      usesNativeSideChatFork(get().sessionHarness) && isSideChatCommand(text.trim());
    const targetState = pinnedId === null ? get() : setterForState(pinnedId);
    const compacts =
      opts?.command === "compact" || isCompactControl(targetState?.sessionHarness, text, files);
    if (compacts && rejectBusyCompact(pinnedId ?? get().conversationId)) {
      opts?.onError?.("Compact is disabled while a chat is in progress");
      return;
    }
    // Nothing may overtake a first message still held for startup: queue behind it.
    if (
      !compacts &&
      opts?.nativeChildAction !== "steer" &&
      !opts?.reusePendingTempId &&
      targetState !== null &&
      holdsInitialDraft(targetState)
    ) {
      const target = pinnedId ?? get().conversationId;
      if (opts?.onError !== undefined) {
        // Callers with their own failure handling take the message back, e.g. the queue.
        opts.onError("This session is still starting. Try again once it has started.");
      } else if (target !== null) {
        // Queue it behind the held message, in the session it was meant for.
        const queuedFor = target === get().conversationId ? get() : setterForState(target);
        const queuedAgentId = queuedFor?.boundAgentId ?? agentId;
        setActive((s) => ({
          queuedMessages: [
            ...s.queuedMessages,
            {
              queueId: `q_${randomUUID()}`,
              ...queuedWorkspaceContext(target),
              ...binding,
              text,
              stableId,
              conversationId: target,
              agentId: queuedAgentId,
              ...(files && files.length > 0 ? { files } : {}),
              ...(opts?.replyDraft ? { replyDraft: opts.replyDraft } : {}),
            },
          ],
        }));
        if (retainUntilSettled && draftPersistenceScope()) await waitForQueueSnapshot();
        opts?.onQueued?.();
      }
      return;
    }
    if (opensSideChat) {
      useChatStore.setState({ awaitingSideChatFor: pinnedId ?? get().conversationId });
    }
    const skipPendingBubble = opensSideChat || compacts;
    const initialDraft =
      opts?.reusePendingTempId != null
        ? targetState?.pendingUserMessages.find((p) => p.tempId === opts.reusePendingTempId)
            ?.initialDraft
        : !skipPendingBubble && targetState && wouldHoldSend(targetState)
          ? { text, files: files ?? [] }
          : undefined;
    // Non-native sends persist at POST time, so only a native session leaves
    // the bubble pending until the agent actually reads it.
    const sentMidTurn =
      targetState?.isNativeTerminalSession === true && targetState.sessionStatus === "running";
    const alreadyStreaming =
      opts?.reusePendingTempId != null
        ? false
        : pinnedId === null
          ? get().status === "streaming"
          : setterForState(pinnedId)?.status === "streaming";
    if (!alreadyStreaming && !opensSideChat) {
      // Latch on the SAME entry as `status`, in one patch, so they can't
      // diverge — a new chat buffers both on root and `adoptPreSessionState`
      // moves them onto the entry together.
      pinnedSetter({ status: "streaming", activeResponse: null, sendLatchedAt: Date.now() });
    }

    // Push to `pendingUserMessages` BEFORE the POST so the bubble
    // renders immediately AND so `session.input.consumed` finds an
    // entry to promote even if the SSE event races ahead of the POST
    // response (separate TCP connections; either can resolve first).
    // FIFO promotion in the consumed handler matches this pending
    // entry to the eventual server item id.
    // Reuse a bubble already on the entry (navigate-first flow) rather than
    // mint a new one, so the message the user has already seen isn't duplicated.
    const reuseTempId = opts?.reusePendingTempId ?? null;
    let tempId: string;
    if (reuseTempId !== null) {
      tempId = reuseTempId;
    } else {
      pendingSeq += 1;
      tempId = `pend_${pendingSeq}`;
    }
    const pendingFileBlocks: MessageContentBlock[] = (files ?? []).map((file) => {
      const filename = file.name || "image.png";
      // Key the placeholder id on the File's stable identity, not its name:
      // pasted screenshots all arrive named "image.png", so a name-derived
      // id would collide across attachments and strand a ghost chip (React
      // dedupes on the shared key) until a refresh replaces it with the
      // server's unique file_id.
      const fileId = `${PENDING_FILE_PREFIX}${attachmentKey(file)}`;
      return file.type.startsWith("image/")
        ? { type: "input_image" as const, file_id: fileId, filename }
        : { type: "input_file" as const, file_id: fileId, filename };
    });
    const content: MessageContentBlock[] = [
      ...pendingFileBlocks,
      ...(text.trim() ? [{ type: "input_text" as const, text }] : []),
    ];
    const selfAuthor = getCurrentAuthorId();
    if (reuseTempId === null) {
      pinnedSetter((s) => ({
        pendingUserMessages: skipPendingBubble
          ? s.pendingUserMessages
          : [
              ...s.pendingUserMessages,
              {
                tempId,
                stableId,
                content,
                ...(initialDraft ? { initialDraft } : {}),
                createdAtS: Math.floor(Date.now() / 1000),
                ...(selfAuthor !== null ? { author: selfAuthor } : {}),
                ...(sentMidTurn ? { sentMidTurn } : {}),
              },
            ],
        // A new turn does NOT supersede the background-shell tally: shells
        // launched in an earlier turn keep running across the turn boundary, so
        // the composer pill must stay lit alongside the "Working…" shimmer rather
        // than blink off the moment the user sends. The count is sticky (see the
        // `session_status` handler) and the next Stop hook re-reports it
        // authoritatively. Only the parked-dialog reason clears — a fresh send is
        // not parked on a dialog.
        blockedOn: null,
      }));
    } else {
      pinnedSetter((s) => ({
        pendingUserMessages: s.pendingUserMessages.map((message) =>
          message.tempId === tempId ? { ...message, stableId } : message,
        ),
      }));
    }

    // Reserve the entire input before waiting behind an earlier POST. Only
    // this browser owns the attachment bytes until the server answers.
    const owner = draftPersistenceScope();
    const inlineConversation =
      !skipPendingBubble &&
      !opts?.queuedInput &&
      !opts?.reusePendingTempId &&
      !opts?.onError &&
      submitConversationId &&
      !isTempConvId(submitConversationId)
        ? submitConversationId
        : null;
    let direct: DirectSend | undefined =
      owner && retainUntilSettled && inlineConversation
        ? {
            ...queuedWorkspaceContext(inlineConversation),
            ...binding,
            queueOwner: owner,
            ...(opts?.sourceDraftRevision ? { sourceDraftRevision: opts.sourceDraftRevision } : {}),
            conversationId: inlineConversation,
            queueId: `q_${stableId}`,
            stableId,
            agentId,
            text,
            ...(files?.length ? { files } : {}),
            ...(opts?.replyDraft ? { replyDraft: opts.replyDraft } : {}),
            requiresRetry: true,
            awaitingReceipt: true,
            deliveryError: "Receipt pending",
          }
        : undefined;
    let releaseDirect: (() => void) | undefined;
    const permission = () =>
      queryClient?.getQueryData<Session>(["session", submitConversationId])?.permissionLevel;
    const submittedPermission = permission();
    // Interrupt can settle and clear its request before a delayed POST answers.
    let stopped = false;
    const stopWatching =
      direct &&
      conversationRegistry.subscribe((id) => {
        if (id !== submitConversationId || stopped) return;
        const state = conversationRegistry.peek(id)?.getState();
        stopped =
          !!state?.interruptRequest ||
          !!state?.interruptedResponseIds.some(
            (response) => !targetState?.interruptedResponseIds.includes(response),
          );
      });
    let admitted = false;
    let attemptedPost = false;
    let refusedBySnapshot = false;
    let priorReceiptPending = opts?.queuedInput?.awaitingReceipt === true;
    markInputLifecycle("submitted", {
      conversationId: submitConversationId,
      stableId,
      itemId: tempId,
    });
    // Only the composer on screen takes back a send cut off by a reload (see
    // `unsentSendToRestore`); a side chat posts to its child beside the parent.
    const sentOnScreen = pinnedId === null || pinnedId === get().conversationId;

    // Take our place in THIS conversation's send chain: wait for its prior
    // send's network work, then hand off to the next via `releaseSend` in the
    // finally below. This serializes POSTs in submission order without delaying
    // the optimistic bubble rendered above. The wait is bounded (see
    // `enterSendChain`), so a stalled prior send can't queue this one forever.
    const { waitForPrior, rekey, releaseSend } = enterSendChain(submitConversationId);

    // The session this send actually posts to, once resolved. Read in the
    // catch to decide whether a failure may touch the active session's UI.
    let postedSessionId: string | null = null;
    let initialDispatched = false;
    const initialSendPending = () => {
      const id = postedSessionId ?? submitConversationId;
      const state = id === null ? get() : setterForState(id);
      return state?.pendingUserMessages.some((p) => p.tempId === tempId && p.initialDraft);
    };

    inFlightSends.set(stableId, false);
    try {
      if (direct) {
        if (binding.queueOwner && binding.queueOwner !== owner)
          throw new QueueTargetError(REVIEW_TARGET);
        releaseDirect = retainDirectSend(direct);
        try {
          await waitForQueueSnapshot();
          admitted = true;
        } catch {
          // A database that never opened cannot own the draft. A failed
          // update to an existing backup must still stop this submission.
          await waitForQueueSnapshot(true);
        }
        if (authority !== sessionMetadataAuthority()) return;
        if (initialDraft && !initialSendPending()) return;
      }
      // Without a scoped browser backup the composer waits for server custody.
      if (
        !skipPendingBubble &&
        (!inlineConversation || admitted || (!owner && !retainUntilSettled))
      ) {
        admitted = true;
        opts?.onAdmitted?.();
      }
      await waitForPrior();
      // The composer's admission callback has cleared the submitted draft.
      // Commit that edit before a fast server receipt retires the backup.
      if (direct && admitted && opts?.onAdmitted) await waitForSessionDraftSave();
      if (opts?.queuedInput && retainUntilSettled) await waitForQueueSnapshot();
      if ((direct || previous || expectedQueueBinding) && authority !== sessionMetadataAuthority())
        throw new QueueTargetError(REVIEW_TARGET);
      if (initialDraft && !initialSendPending()) return;
      // `rekey` runs INSIDE the call, the moment `createSession` returns and
      // before the new id is published — a send issued during the bind would
      // otherwise resolve that id, find an empty chain, and overtake this POST.
      const sessionId = await ensureBoundSession(agentId, get, opts, submitConversationId, rekey);
      postedSessionId = sessionId;
      const snapshot = () => queryClient?.getQueryData<Session>(["session", sessionId]);
      const verified = previous
        ? await verifyLegacyQueue(previous, authority, snapshot())
        : undefined;
      const check = () => {
        if (direct && stopped) throw new Error("Cancelled before sending.");
        if (
          direct &&
          (authority !== sessionMetadataAuthority() ||
            (submittedPermission !== undefined && submittedPermission !== permission()))
        )
          throw new QueueTargetError(REVIEW_TARGET);
        if (previous || expectedQueueBinding)
          requireQueueTarget(captured, authority, snapshot() ?? verified);
      };
      check();
      // Older servers retry directly from this browser. Check again in case
      // the original receipt arrived between restoration and the Retry click.
      if (opts?.queuedInput?.awaitingReceipt && owner) {
        const remaining = await reconcileRestoredQueue(
          [opts.queuedInput],
          owner,
          new AbortController().signal,
        );
        check();
        if (!remaining.length || inFlightSends.get(stableId) === true) {
          releaseSelectedQueueSend(sessionId, stableId);
          setterFor(sessionId)((state) => ({
            pendingUserMessages: state.pendingUserMessages.filter((p) => p.tempId !== tempId),
            ...(!alreadyStreaming && !state.activeResponse
              ? { status: "idle", sendLatchedAt: null }
              : {}),
          }));
          opts.onAccepted?.();
          return;
        }
        priorReceiptPending = remaining[0]?.awaitingReceipt === true;
      }
      // Until this send settles, the server may hold the message without persisting
      // it, so keep its text where a reload can find it (see `unsentSendToRestore`).
      // Only once identity names the sender: unlike `getCurrentAuthorId`, this id
      // tells the single-user `local` viewer apart from one not yet resolved.
      const senderId = getCurrentUserId();
      if (
        !direct &&
        !compacts &&
        sentOnScreen &&
        senderId?.trim() &&
        text.trim() &&
        !(opts?.queuedInput && draftPersistenceScope() && retainUntilSettled)
      ) {
        rememberUnsentSend(sessionId, {
          stableId,
          ...binding,
          text,
          authorId: senderId,
          ...(opts?.replyDraft ? { replyDraft: opts.replyDraft } : {}),
        });
      }
      if (initialDraft && !(await waitForInitialDispatch(sessionId, tempId))) return;

      if (compacts) {
        // A cold bind's idle snapshot can clear the latch: compact has no pending
        // user bubble. Re-arm at dispatch and retain the active response's owner.
        setterFor(sessionId)({ status: "streaming", sendLatchedAt: Date.now() });
        await postEvent(
          sessionId,
          { type: "compact", data: {} },
          { expectedHostId, expectedQueueBinding },
        );
        opts?.onAccepted?.();
        queryClient?.invalidateQueries({ queryKey: ["conversations"] });
        return;
      }

      // Upload any attached files and build the real content blocks with
      // server-assigned file_ids (input_image for images, input_file
      // otherwise). Plain text (if any) appended last. uploadFileBlock reuses
      // a prior successful upload of the same File so a retry after a
      // post-phase failure doesn't re-upload — and orphan — blobs that landed.
      const fileBlocks =
        opts?.queuedInput?.serverContent?.filter((block) => block.type !== "input_text") ??
        (await uploadFileBlocks(
          sessionId,
          files ?? [],
          !!expectedQueueBinding,
          check,
          expectedQueueBinding,
        ));
      check();
      const serverContent: ContentBlock[] = [
        ...fileBlocks,
        ...(text.trim() ? [{ type: "input_text" as const, text }] : []),
      ];
      // Reusing the stable ID after a reload also requires the exact uploaded
      // file IDs. Replace the reservation under the same queue key before POST.
      if (direct && admitted && fileBlocks.length) {
        direct = { ...direct, serverContent };
        releaseDirect = retainDirectSend(direct);
        await waitForQueueSnapshot();
        check();
      }
      if (initialDraft && !initialSendPending()) return;

      // Promote "pending:<filename>" to real file_ids. Claude-native's
      // session.input.consumed is text-only (transcript round-trip
      // drops input_image blocks), so the consumed handler falls back
      // to the pending file blocks — they must already carry real ids.
      //
      // Targets the session this send posted to, not the visible one: the
      // upload can outlive a switch away, and leaving the bubble on
      // `pending:<filename>` ids means the consumed fallback commits those
      // placeholders as if they were real attachments.
      if (fileBlocks.length > 0) {
        setterFor(sessionId)((s) => ({
          pendingUserMessages: s.pendingUserMessages.map((p) =>
            p.tempId === tempId ? { ...p, content: serverContent } : p,
          ),
        }));
      }

      if (initialDraft) {
        // From this point Interrupt belongs to the runner, not the local draft.
        setterFor(sessionId)((s) => ({
          pendingUserMessages: s.pendingUserMessages.map((p) =>
            p.tempId === tempId ? { ...p, initialDraft: undefined } : p,
          ),
          status: "streaming",
          sendLatchedAt: Date.now(),
        }));
        initialDispatched = true;
      }
      attemptedPost = true;
      const postResult = await postEvent(
        sessionId,
        {
          type: "message",
          data: {
            role: "user",
            content: serverContent,
            stable_id: stableId,
            ...(opts?.nativeChildAction ? { native_child_action: opts.nativeChildAction } : {}),
            ...(opts?.nativeChildTurnId !== undefined
              ? { response_id: opts.nativeChildTurnId }
              : {}),
          },
        },
        {
          holdWhenHostOffline: opts?.nativeChildAction !== "steer",
          expectedHostId,
          expectedQueueBinding,
        },
      )
        .then((result) => {
          if (!result.denied && result.queued !== true)
            throw new Error("The server did not acknowledge this message.");
          return result;
        })
        .catch(async (error): Promise<PostEventResponse> => {
          const retained = direct ?? (priorReceiptPending ? opts?.queuedInput : undefined);
          if (retained?.queueOwner) {
            if (inFlightSends.get(stableId) === true) return { queued: true };
            if (!definiteSendRefusal(error) && authority === sessionMetadataAuthority()) {
              const [remaining] = await reconcileRestoredQueue(
                [retained],
                retained.queueOwner,
                new AbortController().signal,
              );
              if (!remaining || inFlightSends.get(stableId) === true) return { queued: true };
              refusedBySnapshot = remaining.awaitingReceipt === false;
              if (refusedBySnapshot) priorReceiptPending = false;
            }
            throw error;
          }
          const answered =
            error instanceof ApiError &&
            error.code !== null &&
            error.code !== "command_outcome_unknown";
          // Only the answer was lost when the server already keeps the message for the agent.
          if (
            !answered &&
            authority === sessionMetadataAuthority() &&
            (await waitsForAgent(sessionId, stableId))
          )
            return { queued: true };
          throw error;
        });
      if (direct && authority !== sessionMetadataAuthority()) return;
      // Policy denied the input — the server returned immediately
      // without starting a turn or persisting the user message, so
      // no session.input.consumed will reconcile this exact optimistic
      // bubble. Settle local state from the POST response instead of
      // depending on the live stream being connected.
      if (postResult.denied) {
        releaseSelectedQueueSend(sessionId, stableId);
        if (opts?.queuedInput)
          opts.onError?.(
            "Message denied. Review before sending.",
            priorReceiptPending ? "pending" : undefined,
          );
        if (direct) {
          if (admitted) await restoreRefusedDirectSend(direct);
          if (authority !== sessionMetadataAuthority()) return;
          toast.error("Message denied. Review before sending.");
        } else if (opts?.onAdmitted && admitted) {
          recordFailedSendDraft({
            conversationId: sessionId,
            ...binding,
            text,
            files: files ?? [],
            stableId,
            locallyAdmitted: true,
            serverRefused: true,
            replyDraft: opts.replyDraft,
          });
        }
        // Target the session this send posted to: the user may have navigated
        // away while the POST was open, and settling the VISIBLE conversation
        // would clobber an unrelated chat's composer state.
        setterFor(sessionId)((s) => {
          const patch: Partial<ChatState> = {
            pendingUserMessages: s.pendingUserMessages.filter((p) => p.tempId !== tempId),
          };
          if (!alreadyStreaming) {
            patch.status = "idle";
            patch.sessionStatus = "idle";
            patch.backgroundTaskCount = 0;
            patch.backgroundTasks = [];
          }
          return patch;
        });
      } else {
        markInputLifecycle("accepted", {
          conversationId: sessionId,
          stableId,
          pendingId: postResult.pendingId,
          itemId: postResult.itemId,
        });
        // POST accepted: the server can now account for this message
        // (native: pending_inputs replay until the round-trip commits it;
        // non-native: already persisted). Mark the bubble settled — that is
        // what releases this conversation's entry for eviction, since the
        // server can now replay it. The bubble keeps rendering until its
        // consumed event pops it.
        setterFor(sessionId)((s) => {
          const pending = s.pendingUserMessages.map((p) =>
            p.tempId === tempId
              ? {
                  ...p,
                  posted: true,
                  ...(postResult.itemId ? { itemId: postResult.itemId } : {}),
                  ...(postResult.position !== undefined
                    ? { position: postResult.position, itemId: postResult.itemId ?? p.stableId }
                    : {}),
                  ...(postResult.pendingId ? { pendingId: postResult.pendingId } : {}),
                }
              : p,
          );
          return {
            ...reconcileExactPendingInputs(s.blocks, s, pending),
            settledShellInputs: s.settledShellInputs.map((entry) =>
              entry.tempId === tempId && postResult.pendingId
                ? { ...entry, pendingId: postResult.pendingId }
                : entry,
            ),
          };
        });
        opts?.onAccepted?.();
      }
      // Note: native-terminal messages return a `pending_id`, but the
      // optimistic bubble deliberately keeps its client temp id as its
      // stable React key — swapping it to the server id mid-send forces
      // a bubble remount (a visible flink). The eventual
      // `pendingId` links it to a later receipt without changing the React key.
      // Refresh the sidebar without waiting for the 4 s `useConversations`
      // poll — picks up server-side title auto-gen and any runner_id /
      // status transitions that happen during the turn.
      queryClient?.invalidateQueries({ queryKey: ["conversations"] });
    } catch (err) {
      if (initialDraft && !initialDispatched && !initialSendPending()) return;
      const review =
        opts?.queuedInput &&
        authority === sessionMetadataAuthority() &&
        (await needsTargetReview(opts.queuedInput, err));
      if (
        authority !== sessionMetadataAuthority() &&
        (direct || previous || expectedQueueBinding)
      ) {
        releaseSelectedQueueSend(submitConversationId, stableId);
        return;
      }
      const { message, code } = describeSendFailure(err);
      // A codex `/side` that armed the side-chat latch (line ~2103) but then
      // failed — e.g. the host is too old and the server refused — must disarm
      // it, or the next sub-agent created under this parent would wrongly open
      // as a side-chat tab. Clear only our own arm: a newer `/side` re-arm or a
      // `session_created` that already consumed the latch must not be clobbered.
      if (opensSideChat && get().awaitingSideChatFor === submitConversationId) {
        useChatStore.setState({ awaitingSideChatFor: null });
      }
      // A caller that owns its own failure UX (e.g. a codex `/side`, whose error
      // belongs to the side-chat tab, not the parent chat) takes the message and
      // suppresses the default surfacing below — no restored draft, no error
      // block in the parent transcript. The bubble rollback + status settle still
      // run so the parent isn't left mid-send.
      // The host is offline and the server recorded nothing: queue the message
      // ahead of this conversation's others and send it once the host is back.
      const holdTarget = postedSessionId ?? submitConversationId;
      const heldForHost =
        !priorReceiptPending &&
        opts?.nativeChildAction !== "steer" &&
        err instanceof ApiError &&
        err.code === HOST_OFFLINE_CODE &&
        (!direct || (admitted && !stopped && permission() === submittedPermission)) &&
        holdTarget !== null;
      if (heldForHost) {
        holdSendForHost(holdTarget, message, {
          ...binding,
          text,
          stableId,
          ...(direct?.serverContent ? { serverContent: direct.serverContent } : {}),
          ...(agentId ? { agentId } : {}),
          ...(files && files.length > 0 ? { files } : {}),
          ...(opts?.replyDraft ? { replyDraft: opts.replyDraft } : {}),
        });
      }
      if (heldForHost) opts?.onQueued?.();
      const callerHandlesError = heldForHost || opts?.onError !== undefined;
      if (review) opts?.onError?.(REVIEW_TARGET, "target");
      else if (
        priorReceiptPending ||
        (opts?.queuedInput?.awaitingReceipt &&
          attemptedPost &&
          !definiteSendRefusal(err) &&
          !refusedBySnapshot &&
          !heldForHost)
      )
        opts?.onError?.(message, "pending");
      else if (opts?.queuedInput && err instanceof ApiError && err.status === 409)
        opts.onError?.(message, "conflict");
      else if (!heldForHost) opts?.onError?.(message);
      releaseSelectedQueueSend(holdTarget, stableId);
      // Hand the failed message back to the composer so the user can retry it —
      // a failed send has no server-side record, so nothing else would restore
      // it. Keyed by the session it was meant for, so it lands in the right
      // composer even after a switch away. Written to that conversation's entry
      // (`failedSendDraft` is conversation-scoped); the composer reads whichever
      // conversation is active and guards on the id before restoring.
      const draftSessionId = postedSessionId ?? submitConversationId;
      // A first message that never left the browser goes back to the composer;
      // what was queued behind it waits for an explicit retry rather than going first.
      if (initialDraft && !initialDispatched && draftSessionId !== null) {
        suspendQueuedMessages(draftSessionId);
      }
      // A coded error confirms refusal; a transport failure leaves delivery
      // unknown unless this retries a previously refused send.
      const answeredWithRefusal =
        err instanceof ApiError && err.code !== null && err.code !== "command_outcome_unknown";
      let serverRefused = answeredWithRefusal || retriesRefusedSend;
      const draftState =
        draftSessionId === null ? get() : (setterForState(draftSessionId) ?? get());
      // A consumed receipt or confirmed native input alias proves this attempt
      // reached the runner, whatever became of the POST's answer.
      let deliveredDespiteFailure = inFlightSends.get(stableId) === true;
      let unsettled = false;
      if (direct) serverRefused = !attemptedPost || refusedBySnapshot || definiteSendRefusal(err);
      if (
        !direct &&
        !deliveredDespiteFailure &&
        !serverRefused &&
        draftSessionId !== null &&
        hasCommittedItem(draftState.blocks, stableId)
      ) {
        // Only a snapshot can have put the item in the transcript, and it may
        // predate the runner's verdict (the server persists before it forwards).
        // The server records a rejection before answering the POST, so a fresh
        // snapshot settles it; if that fetch fails too, the draft comes back
        // unsettled and the next live acknowledgement or snapshot decides.
        const verdict = await sendVerdictFromServer(draftSessionId, stableId);
        // The acknowledgement may have landed while that fetch was out; it
        // outranks whatever the fetch said or failed to say.
        if (inFlightSends.get(stableId) === true) deliveredDespiteFailure = true;
        else if (verdict === "refused") serverRefused = true;
        else if (verdict === "delivered") deliveredDespiteFailure = true;
        else unsettled = true;
      }
      if (deliveredDespiteFailure) opts?.onAccepted?.();
      if (direct && admitted && !callerHandlesError && !deliveredDespiteFailure) {
        if (!attemptedPost) await restoreRefusedDirectSend(direct);
        else keepDirectSendForRetry(direct, serverRefused);
        if (authority !== sessionMetadataAuthority()) return;
      } else if (
        (!direct || (!admitted && attemptedPost)) &&
        !callerHandlesError &&
        !deliveredDespiteFailure &&
        draftSessionId !== null &&
        (text.trim() !== "" || (files?.length ?? 0) > 0)
      ) {
        recordFailedSendDraft({
          conversationId: draftSessionId,
          ...binding,
          ...(opts?.onAdmitted && admitted ? { locallyAdmitted: true } : {}),
          text,
          files: files ?? [],
          stableId,
          serverRefused,
          ...(unsettled ? { unsettled: true } : {}),
          ...(opts?.replyDraft ? { replyDraft: opts.replyDraft } : {}),
        });
      }
      // Settle the conversation this send targeted, wherever the user is now:
      // its bubble must roll back and its status must not stay "streaming"
      // forever. Target `postedSessionId ?? submitConversationId` (mirroring the
      // draft restore above): a bind failure throws before `postedSessionId` is
      // assigned, but the pin/submit id already names the session — so a failed
      // navigate-first first turn settles the REAL new session, not whatever
      // chat the user has since switched to. Null id (the landing composer's own
      // failure) falls back to the active conversation.
      const failTarget = postedSessionId ?? submitConversationId;
      const failSet = failTarget === null ? setActive : setterFor(failTarget);
      const failGet = (): ChatState =>
        failTarget === null ? get() : (setterForState(failTarget) ?? get());
      // Roll back the optimistic bubble — no server idle will fire.
      failSet((s) => ({
        pendingUserMessages: s.pendingUserMessages.filter((p) => p.tempId !== tempId),
      }));
      // A delivered send needs no card. One the server never answered may still
      // arrive, so its card names the send for the commit that retracts it.
      const sentText = failGet().isNativeTerminalSession ? messageContentText(content) : "";
      const failureCard: ErrorBlock | null = deliveredDespiteFailure
        ? null
        : {
            ...makeClientErrorBlock(message, code),
            ...(serverRefused
              ? {}
              : { unansweredSend: { stableId, ...(sentText ? { text: sentText } : {}) } }),
          };
      if (!alreadyStreaming) {
        if (failGet().activeResponse !== null) {
          // A response bubble already exists (the turn started, then failed)
          // — mark it failed so the error rides on that bubble.
          finalizeActive(failSet, "failed", message, null);
        } else if (!callerHandlesError && failureCard !== null) {
          // No response bubble to carry the failure — the turn never started
          // (e.g. the runner never came online, so POST /events 503'd). Append
          // a standalone error block so the user sees WHY nothing happened
          // instead of being left on a silent, empty composer. Skipped when the
          // caller owns the error UX (it surfaces the failure elsewhere).
          failSet((s) => ({ blocks: [...s.blocks, failureCard] }));
        }
        failSet({
          status: "idle",
          sessionStatus: "idle",
          backgroundTaskCount: 0,
          backgroundTasks: [],
        });
      } else {
        // Sent alongside an already-streaming turn (or a stranded latch): the
        // bubble is rolled back above, so without a block the message vanishes
        // with no trace — the failure mode that makes this class of bug so hard
        // to see. Surface it WITHOUT touching the turn lifecycle: finalizeActive
        // would fail a live response, and settling status would end a turn that
        // is still running. Skipped when the caller owns the error UX.
        if (!callerHandlesError && failureCard !== null) {
          failSet((s) => ({ blocks: [...s.blocks, failureCard] }));
        }
      }
    } finally {
      inFlightSends.delete(stableId);
      stopWatching?.();
      releaseDirect?.();
      if (postedSessionId !== null) forgetUnsentSend(postedSessionId, stableId);
      // Release the next queued send regardless of success/failure so one
      // failed POST can't stall the chain forever.
      releaseSend();
    }
  },

  sendSlashCommand: async (name, args, agentId, opts) => {
    if (!agentId) {
      throw new Error("chatStore.sendSlashCommand: no agentId");
    }
    // See `send`: an explicit pin (navigate-first background dispatch) targets
    // the just-created session even after the user moved to another chat.
    const pinnedId = opts?.pinnedConversationId ?? null;
    const pinnedSetter: typeof setActive = pinnedId === null ? setActive : setterFor(pinnedId);
    // Mirror `send`'s lifecycle scaffolding (streaming flag + send-chain
    // serialization) so a skill invocation behaves like any other turn.
    const alreadyStreaming =
      pinnedId === null
        ? get().status === "streaming"
        : setterForState(pinnedId)?.status === "streaming";
    if (!alreadyStreaming) {
      // See `send`: latch and status on one entry, in one patch.
      pinnedSetter({ status: "streaming", activeResponse: null, sendLatchedAt: Date.now() });
    }
    // Optimistic echo of the typed command, mirroring `send`. Without it
    // the chat shows nothing until the server's `slash_command` receipt
    // arrives over SSE — and on a fresh session that POST is held open
    // while the host boots a runner and resolves the skill, so a
    // skill-first session flashed the empty-chat state for seconds. The
    // pump's `slash_command` case pops this FIFO entry the moment the
    // receipt (and its synthesized `${id}:user` echo block) lands, so the
    // optimistic bubble swaps for the committed one in the same flush.
    pendingSeq += 1;
    const tempId = `pend_${pendingSeq}`;
    const commandText = args ? `/${name} ${args}` : `/${name}`;
    const selfAuthor = getCurrentAuthorId();
    pinnedSetter((s) => ({
      pendingUserMessages: [
        ...s.pendingUserMessages,
        {
          tempId,
          content: [{ type: "input_text" as const, text: commandText }],
          createdAtS: Math.floor(Date.now() / 1000),
          ...(selfAuthor !== null ? { author: selfAuthor } : {}),
        },
      ],
    }));

    // Pin the destination at submit time — see `send` above for why a late
    // resolve mis-routes to the session the user has since switched to.
    const submitConversationId = pinnedId ?? get().conversationId;

    const expectedHostId = submitConversationId
      ? queuedWorkspaceContext(submitConversationId).hostId
      : undefined;
    const { waitForPrior, rekey, releaseSend } = enterSendChain(submitConversationId);

    // The session this command actually posts to, once resolved.
    let postedSessionId: string | null = null;

    try {
      await waitForPrior();
      // See `send`: rekey inside the call, before the new id is visible.
      const sessionId = await ensureBoundSession(agentId, get, opts, submitConversationId, rekey);
      postedSessionId = sessionId;
      // Same wire shape the REPL sends (repl/_repl.py). The server resolves
      // the skill, persists a visible receipt + hidden `<skill>` meta
      // message, and forwards the meta to the runner.
      const postResult = await postEvent(
        sessionId,
        {
          type: "slash_command",
          data: {
            kind: "skill",
            name,
            arguments: args,
            ...(opts?.stableId || setterForState(sessionId)?.startupPending
              ? { stable_id: opts?.stableId ?? randomUUID().replace(/-/g, "") }
              : {}),
          },
        },
        { expectedHostId },
      );
      if (postResult.denied) {
        // Denied commands publish no receipt, so nothing will pop the
        // optimistic echo — roll it back here alongside the status settle.
        // Targets the session the command posted to: a backgrounded
        // conversation must still roll its echo back, and settling the VISIBLE
        // one would clobber an unrelated chat.
        setterFor(sessionId)((s) => {
          const patch: Partial<ChatState> = {
            pendingUserMessages: s.pendingUserMessages.filter((p) => p.tempId !== tempId),
          };
          if (!alreadyStreaming) {
            patch.status = "idle";
            patch.sessionStatus = "idle";
            patch.backgroundTaskCount = 0;
            patch.backgroundTasks = [];
          }
          return patch;
        });
      } else {
        // POST accepted: the server persisted the visible receipt, so
        // navigation can rely on the snapshot — mark the echo settled
        // and drop any stash copy. Without this, an echo stashed by a
        // mid-POST navigate-away strands forever: the receipt is a
        // SlashCommandBlock, not a user message, so the navigate-back
        // text dedupe can never match it, and no consumed event fires.
        setterFor(sessionId)((s) => ({
          pendingUserMessages: s.pendingUserMessages.map((p) =>
            p.tempId === tempId ? { ...p, posted: true } : p,
          ),
        }));
        opts?.onAccepted?.();
      }
      queryClient?.invalidateQueries({ queryKey: ["conversations"] });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Settle the conversation this command targeted, wherever the user is
      // now: its echo must roll back and its status must not stay "streaming"
      // forever. Target `postedSessionId ?? submitConversationId` (mirrors
      // `send`'s catch): a bind failure throws before `postedSessionId` is set,
      // but the pin/submit id already names the session, so a failed pinned
      // command settles the real session, not the visible one. Null → active.
      const failTarget = postedSessionId ?? submitConversationId;
      const failSet = failTarget === null ? setActive : setterFor(failTarget);
      // Roll back the optimistic echo — no receipt will reconcile it.
      failSet((s) => ({
        pendingUserMessages: s.pendingUserMessages.filter((p) => p.tempId !== tempId),
      }));
      if (!alreadyStreaming) {
        finalizeActive(failSet, "failed", message, null);
        failSet({ status: "idle" });
      } else {
        // Same as `send`: surface the failure without settling a turn that may
        // still be live, so a failed command can't vanish silently.
        const { code } = describeSendFailure(err);
        failSet((s) => ({ blocks: [...s.blocks, makeClientErrorBlock(message, code)] }));
      }
    } finally {
      releaseSend();
    }
  },

  stop: async (targetId, requireObservedTurn = false, readOnly) => {
    const target = actionTarget(get, targetId);
    const state = target.state;
    const sessionId = state.conversationId;
    if (!sessionId) return;
    const prior = state.interruptRequest;
    if (prior?.phase === "sending" || (readOnly === "check" && !prior)) return;
    const initialDraft = state.pendingUserMessages.find((p) => p.initialDraft)?.initialDraft;
    if (initialDraft && !prior && !readOnly) {
      const draft = getSessionDraft(sessionId) ?? initialDraft;
      setSessionDraft(sessionId, draft);
      target.write({
        pendingUserMessages: state.pendingUserMessages.filter((message) => !message.initialDraft),
        ...(state.activeResponse?.state === "streaming" || state.sessionStatus === "running"
          ? {}
          : { status: "idle", sendLatchedAt: null }),
        failedSendDraft: { ...draft, conversationId: sessionId },
      });
      // What was queued behind it must not go first; it waits for an explicit retry.
      suspendQueuedMessages(sessionId);
      // A local follow-up must not prevent Interrupt from stopping earlier work.
      if (
        state.activeResponse?.state !== "streaming" &&
        state.sessionStatus !== "running" &&
        state.sessionStatus !== "waiting" &&
        state.backgroundTaskCount === 0
      )
        return;
    }
    if (isTempConvId(sessionId)) return;
    const entry = conversationRegistry.peek(sessionId);
    const reader = entry ? entryGetter(entry) : get;
    const write = entry ? entrySetter(entry) : target.write;
    const scope = transcriptCursorScope(sessionId);
    const owns = () =>
      transcriptCursorScope(sessionId) === scope &&
      conversationRegistry.peek(sessionId) === entry &&
      reader().conversationId === sessionId;
    const responseId =
      state.activeResponse?.state === "streaming" ? state.activeResponse.responseId : null;
    const codex = state.sessionHarness === "codex-native" || isCodexTurn(responseId);
    const needsTarget = codex && !isCodexTurn(responseId);
    const discovering = readOnly === "discover";
    if (discovering && (!needsTarget || prior || state.sessionStatus !== "running")) return;
    if (requireObservedTurn && !responseId && !prior && state.sessionStatus !== "running") return;
    const request = {
      requestId: crypto.randomUUID(),
      responseId,
      phase: "sending" as const,
    };
    // Background discovery is silent and never locks out an explicit Stop.
    if (!discovering) write({ interruptRequest: request });
    const stillPending = () => {
      if (!owns() || reader().interruptRequest !== (discovering ? null : request)) return false;
      const current = reader();
      if (
        current.activeResponse?.responseId !== state.activeResponse?.responseId ||
        current.activeResponse?.state !== state.activeResponse?.state ||
        current.sessionStatus !== state.sessionStatus ||
        current.sendLatchedAt !== state.sendLatchedAt
      ) {
        if (!discovering) write({ interruptRequest: null });
        return false;
      }
      return true;
    };
    // Never replay an ambiguous delivery. Only a rejected, exact native turn
    // can be retried, once, after a fresh read confirms that same identity.
    let retryConflict = false;
    const dispatch = async (): Promise<PostEventResponse["interruptOutcome"]> => {
      try {
        const ack = await interruptSession(sessionId, responseId ?? undefined, request.requestId);
        if (!ack?.interruptOutcome && stillPending()) write({ interruptRequest: null });
        return ack?.interruptOutcome;
      } catch (error) {
        retryConflict = codex && error instanceof ApiError && error.status === 409;
        return undefined;
      }
    };
    const canDispatch = !readOnly && !needsTarget && (!prior || prior.responseId === responseId);
    const outcome = canDispatch ? await dispatch() : undefined;
    const signal = AbortSignal.timeout(8_000);
    // Give accepted requests time to settle on the stream. Read-only checks
    // after a lost receipt also cover a late idle edge or a transient outage.
    /* oxlint-disable no-await-in-loop */
    for (const delay of [outcome === "accepted" ? 300 : 0, 300, 700]) {
      // Refresh server state on supersession even if the stream won the race.
      // The response can only update the original, still-pending turn.
      if (!(delay === 0 && outcome === "superseded" && owns()) && !stillPending()) return;
      if (delay) await abortableDelay(delay, signal);
      if (delay && !stillPending()) return;
      if (signal.aborted) break;
      let fresh: Session;
      try {
        fresh = await getSessionSlim(sessionId, { refreshState: true, signal });
      } catch {
        continue;
      }
      if (!stillPending()) return;
      if (fresh.id !== sessionId || signal.aborted) continue;
      const ended = ["idle", "failed", "waiting"].includes(fresh.status);
      const active = fresh.activeResponseId;
      if (!ended && (fresh.status !== "running" || !active || (codex && !isCodexTurn(active))))
        continue;
      if (discovering && ended) return;
      if (!ended && active === responseId && !readOnly) {
        if (retryConflict) {
          await dispatch();
          retryConflict = false;
        }
        continue;
      }
      const current = reader();
      write({
        ...reconnectStatusPatch(fresh, current, state.mcpStartupLaunch, state.todos),
        ...(current.turnRetry !== state.turnRetry && fresh.status === "running"
          ? { turnRetry: current.turnRetry }
          : {}),
        interruptRequest:
          !ended && !discovering && (needsTarget || (readOnly === "check" && active === responseId))
            ? { ...request, responseId: active ?? null, phase: "ready" }
            : null,
      });
      return;
    }
    /* oxlint-enable no-await-in-loop */
    if (!discovering && stillPending())
      write({ interruptRequest: { ...request, phase: "unconfirmed" } });
  },

  switchTo: async (conversationId, { observe = true } = {}) => {
    if (get().conversationId === conversationId) {
      if (observe && conversationId !== null) await ensureConversationStreamed(conversationId);
      return;
    }

    // Whether this conversation is already live AND current decides everything
    // below, so read it before anything can create the entry. A retained entry
    // whose stream died (terminal status, failed bind) is deliberately NOT
    // treated as live: it must cold-bind again or it stays stale forever.
    const wasLive = conversationId !== null && isConversationStreamCurrent(conversationId);
    const wasVisible = conversationId !== null && conversationRegistry.isVisible(conversationId);

    // No abort, no state wipe: the outgoing conversation's entry keeps its
    // stream open and keeps applying events in the background. That is the
    // whole feature — returning to it paints instantly and is already current,
    // instead of paying a reconnect plus a snapshot re-fetch.
    rootSetState({
      conversationId,
      // Clear any pending supersession redirect: we've now switched sessions,
      // so a leftover target (e.g. already consumed by the navigate that
      // brought us here) must not fire again.
      redirectToConversationId: null,
      // Drop any queued "Attach to agent" chip the outgoing composer hadn't
      // drained yet, so it can't bleed into the incoming composer (which drains
      // the store on mount).
      pendingComposerAttachments: [],
    });
    conversationRegistry.setActive(conversationId);

    if (conversationId === null) {
      // Landing route: nothing to project, so reset the mirrored fields to a
      // clean slate rather than leaving the last conversation painted.
      rootSetState(createInitialConversationState() as Parameters<typeof rootSetState>[0]);
      return;
    }

    // A client-only conversation (temp:*) shown while `createSession` is in
    // flight has no server session to bind — its entry holds the optimistic
    // first-message bubble locally. Paint it and return; the background create
    // rekeys it to the real id (which then binds). If the entry is gone (a stale
    // temp URL survived a reload — it can't be re-created), reset to landing
    // state as a backstop; ChatPage redirects the URL to `/` (isStaleTempConvId).
    if (isTempConvId(conversationId)) {
      if (conversationRegistry.peek(conversationId) === undefined) {
        conversationRegistry.setActive(null);
        rootSetState({ conversationId: null } as Parameters<typeof rootSetState>[0]);
        rootSetState(createInitialConversationState() as Parameters<typeof rootSetState>[0]);
        return;
      }
      conversationRegistry.acquire(conversationId);
      publishActiveChat();
      return;
    }

    const entry = conversationRegistry.acquire(conversationId);
    if (!wasLive) {
      // Cold entry: nothing is hydrated yet, so the page must show the
      // hydrating placeholder rather than mount the composer against empty
      // state. Without this, session-scoped model fields are still null and the
      // composer briefly paints incomplete configuration until the snapshot lands.
      // A live entry deliberately skips this — painting it instantly, with no
      // placeholder, is the whole point of keeping streams open.
      entry.setState({
        loadingConversation: entry.getState().blocks.length === 0,
        conversationLoadError: null,
      });
    }
    // Paint whatever the entry already holds. For a live entry that is the
    // current transcript; for a fresh one it is the initial state.
    publishActiveChat();
    const retained = entry.getState();
    const controller = wasLive ? retained.abortController : null;
    // A retained stream can miss a terminal edge while the list already shows
    // idle. Check before history recovery, including route-only activation.
    if (controller !== null && !retained.loadingConversation && hasRetainedBusyTurn(retained)) {
      void reconcileActiveSessionStatus(
        conversationId,
        controller,
        entrySetter(entry),
        entryGetter(entry),
        true,
      );
    }
    if (!observe) return;
    if (wasLive) {
      // Legacy streams can stay open on the wrong replica without delivering
      // events. Revalidate them and newly revealed views against saved history;
      // negotiated visible streams already reconcile their revision checkpoints.
      const checkpoint = controller ? conversationSynchronization(controller).cursor : undefined;
      // A continuously visible negotiated stream already owns gap recovery.
      // Moving focus only changes the root projection, not its observation.
      if (
        wasVisible &&
        !entry.getState().loadingConversation &&
        sessionUpdatesSocket.isConnected() &&
        sessionUpdatesSocket.supportsTranscripts() &&
        checkpoint?.stream_epoch !== undefined &&
        checkpoint.after_revision !== undefined
      )
        return;
      void reconcileOnReconnect(
        conversationId,
        entrySetter(entry),
        entryGetter(entry),
        controller === null ? undefined : nativePreviewTombstonesByController.get(controller),
      );
      return;
    }

    // Cold entry: bind its stream and hydrate history. `hydratePending` replays
    // the snapshot's un-consumed native messages — correct here because a fresh
    // entry has no live optimistic bubbles to overwrite. This is the only path
    // that loads a session on switch (a live/current one paints instantly and
    // returned above), so time it as the get_session CUJ.
    const getInteraction = startTimedInteraction("get_session", conversationId);
    try {
      await bindStream(conversationId, entrySetter(entry), entryGetter(entry), true);
      // bindStream catches a snapshot failure into `conversationLoadError`
      // instead of throwing, so read it to report the real outcome.
      if (entry.getState().conversationLoadError !== null) getInteraction.fail();
      else getInteraction.complete();
    } catch (error) {
      getInteraction.fail();
      throw error;
    }
  },

  submitApproval: async (elicitationId, action, content, meta, conversationId) => {
    // Operate on the passed conversation (a side-chat child) or the active one.
    // A side-chat pane renders the same approval card but its elicitation lives
    // in the CHILD's entry, so reading/writing the active conversation's blocks
    // would answer the wrong session and leave the child blocked.
    const sessionId = conversationId ?? get().conversationId;
    if (!sessionId) return;
    const scopedState = conversationId ? setterForState(conversationId) : get();
    const write = setterFor(sessionId);
    const originalBlock = scopedState?.blocks.find(
      (b): b is ElicitationBlock => b.type === "elicitation" && b.elicitationId === elicitationId,
    );
    if (!originalBlock || originalBlock.status !== "pending" || originalBlock.runnerDelivery)
      return;
    const codex = isCodexElicitation(originalBlock);
    if (originalBlock.nativeDelivery?.state === "sending" || (codex && originalBlock.response))
      return;
    const targetSessionId = originalBlock.targetSessionId ?? sessionId;
    // Keep Codex forms mounted while sending. The response object identifies
    // this attempt so a receipt or a newer offer supersedes its late result.
    const responseValue = {
      action,
      ...(content === undefined ? {} : { content }),
      ...(meta === undefined ? {} : { _meta: meta }),
    };
    write((s) => ({
      blocks: s.blocks.map((b) =>
        b === originalBlock
          ? b.nativeDelivery
            ? {
                ...b,
                nativeDelivery: { ...b.nativeDelivery, state: "sending", action },
                response: responseValue,
              }
            : { ...b, status: codex ? "pending" : "responded", response: responseValue }
          : b,
      ),
    }));
    const recordDecision = () =>
      emitInteractionPhase({
        interactionId: elicitationId,
        interactionKind: "approval",
        phase: "complete",
        status: action === "accept" ? "success" : action === "decline" ? "failure" : "cancelled",
      });
    if (!codex) recordDecision();
    const finish = (card: ElicitationBlock, mirror?: ElicitationBlock) =>
      write((s) => ({
        blocks: s.blocks.map((b) =>
          b === mirror || (b.type === "elicitation" && b.response === responseValue) ? card : b,
        ),
      }));
    try {
      await approveElicitation(targetSessionId, elicitationId, responseValue);
    } catch (error) {
      finish(
        codex && isElicitationUnavailable(error)
          ? {
              ...originalBlock,
              status: "responded",
              response: { action: "auto_resolved", reason: "unavailable" },
            }
          : originalBlock,
      );
      return;
    }
    if (codex) {
      finish(
        { ...originalBlock, status: "responded", response: responseValue },
        acceptedQuestionMirrors.get(responseValue),
      );
      recordDecision();
    }
  },

  flashUserMessage: (itemId, targetId) => {
    const target = actionTarget(get, targetId);
    const id = target.state.conversationId;
    const timer = flashTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    target.write({ flashItemId: itemId });
    flashTimers.set(
      id,
      setTimeout(() => {
        flashTimers.delete(id);
        if (id !== null) setterFor(id)({ flashItemId: null });
        else if (get().conversationId === null) setActive({ flashItemId: null });
      }, FLASH_DURATION_MS),
    );
  },

  addComposerAttachment: (attachment, targetId) => {
    const target = actionTarget(get, targetId);
    target.write((s) => {
      const k = composerAttachmentKey(attachment);
      if (s.pendingComposerAttachments.some((a) => composerAttachmentKey(a) === k)) return s;
      return { pendingComposerAttachments: [...s.pendingComposerAttachments, attachment] };
    });
  },

  clearPendingComposerAttachments: (targetId) =>
    actionTarget(get, targetId).write({ pendingComposerAttachments: [] }),

  dismissStreamBudgetBanner: () => rootSetState({ streamBudgetBannerDismissed: true }),

  dismissSandboxAction: (details, targetId) =>
    actionTarget(get, targetId).write({ sandboxActionDismissed: details }),

  dismissBtwSidechat: (targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId } = target.state;
    target.write({ btwSidechat: null });
    // Mirror the close to the terminal so its own /btw overlay (a separate
    // surface) shuts in lockstep. Best-effort and fire-and-forget: the pane
    // overlay also auto-dismisses on the next injected message, so a failed
    // or no-op forward changes nothing the user sees.
    if (conversationId) {
      void postEvent(conversationId, { type: "external_btw_dismiss", data: {} }).catch(() => {});
    }
  },

  markRunnerLaunched: (targetId) =>
    actionTarget(get, targetId).write({ runnerLaunchedAt: Date.now() }),

  compact: async (targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId } = target.state;
    if (!conversationId) return;
    await postEvent(conversationId, { type: "compact", data: {} });
  },
  clearContext: async (targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId } = target.state;
    if (!conversationId) return;
    await postEvent(conversationId, { type: "clear", data: {} });
  },

  refreshSessionState: async (conversationId) => {
    const id = conversationId ?? get().conversationId;
    if (!id) return;
    await refetchRunnerBackedSessionState(id, {
      refreshState: true,
      applyBindingPatch: true,
    });
  },

  refreshSessionUsage: async (conversationId, options) => {
    const id = conversationId ?? get().conversationId;
    if (id) await hydrateSessionUsage(id, true, options?.force);
  },

  setEffort: async (effort, targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId, sessionReasoningEffort: previous } = target.state;
    target.write({ sessionReasoningEffort: effort });
    if (conversationId) {
      if (queryClient === null) {
        throw new Error("chatStore.setEffort: queryClient not initialized");
      }
      const pick = trackLiveSettingPick(conversationId, "reasoningEffort", previous);
      try {
        const session = await queryClient.fetchQuery({
          queryKey: ["session", conversationId],
          queryFn: () => getSessionSlim(conversationId),
          staleTime: Infinity,
          retry: false,
        });
        // Harness has no effort control: undo the optimistic session-scoped write
        // so this conversation doesn't claim an effort the server will never hold.
        // SDK harnesses carry no wrapper label, so resolve their declared effort
        // family to recognize that they do take a ``reasoning_effort`` override.
        if (
          !supportsEffortControl(session, await effortFamilyForSession(session)) &&
          !target.state.codexModelOptions.some((option) => option.supportedReasoningEfforts?.length)
        ) {
          throw new Error("This session has no reasoning effort control.");
        }
        const updated = await updateSession(conversationId, { reasoningEffort: effort });
        if (updated.reasoningEffort !== undefined && updated.reasoningEffort !== effort) {
          pick.confirm(updated.reasoningEffort);
          throw new Error("The harness did not apply the requested effort.");
        }
        pick.confirm(effort);
      } catch (err) {
        // Adopt the server's settled effort, not an earlier unconfirmed pick; keep a newer pick.
        const settled = settledSessionSetting(
          await readSettledSession(conversationId),
          "reasoningEffort",
          pick,
        );
        setterFor(conversationId)((s) =>
          s.sessionReasoningEffort === effort ? { sessionReasoningEffort: settled } : {},
        );
        throw err;
      } finally {
        pick.done();
      }
    }
  },

  setModel: async (model, opts, targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId, sessionModelOverride: previous } = target.state;
    const previousEffort = target.state.sessionReasoningEffort;
    const effort = opts?.reasoningEffort;
    target.write({ sessionModelOverride: model });
    if (conversationId) {
      const expectConfirmation = opts?.expectConfirmation === true && model !== null;
      if (expectConfirmation) {
        // Reported-model sessions: the chip keeps the harness's model until
        // its own report confirms the switch. Mark the ask pending BEFORE
        // the PATCH: the PATCH is held open while the runner drives and
        // CONFIRMS the switch, so the harness's `session.model` report
        // usually arrives before the PATCH resolves — pending set after the
        // response would miss that clear and strand the spinner. The
        // `session.model` event or a `model_change_not_applied` error
        // settles it; the timer is spinner hygiene for the case where
        // neither ever arrives (e.g. the session fell asleep mid-ask) — it
        // outlasts the server's 20 s runner-forward budget.
        setterFor(conversationId)({ pendingModelChange: model });
        setTimeout(() => {
          setterFor(conversationId)((s) =>
            s.pendingModelChange === model ? { pendingModelChange: null } : {},
          );
        }, 30_000);
      }
      const pick = trackLiveSettingPick(conversationId, "modelOverride", previous);
      const effortPick =
        effort === undefined
          ? undefined
          : trackLiveSettingPick(conversationId, "reasoningEffort", previousEffort);
      let session;
      try {
        session = await updateSession(conversationId, {
          modelOverride: model,
          ...(effort !== undefined && { reasoningEffort: effort }),
        });
        pick.confirm(session.modelOverride ?? null);
        effortPick?.confirm(session.reasoningEffort ?? null);
        if (model !== null && session.modelOverride !== model)
          throw new Error("The harness did not apply the requested model.");
        if (effort != null && session.reasoningEffort !== effort)
          throw new Error("The harness did not apply the requested effort.");
      } catch (err) {
        // Read a refused pair from one snapshot. Preserve newer picks and terminal reports.
        const snapshot = await readSettledSession(conversationId);
        const settled = settledSessionSetting(snapshot, "modelOverride", pick);
        const settledEffort =
          effortPick && settledSessionSetting(snapshot, "reasoningEffort", effortPick);
        setterFor(conversationId)((s) => ({
          ...(expectConfirmation && s.pendingModelChange === model
            ? { pendingModelChange: null }
            : {}),
          ...(s.sessionModelOverride === model ? { sessionModelOverride: settled } : {}),
          ...(settledEffort !== undefined && s.sessionReasoningEffort === previousEffort
            ? { sessionReasoningEffort: settledEffort }
            : {}),
        }));
        throw err;
      } finally {
        pick.done();
        effortPick?.done();
      }
      // Server-canonical may differ from the optimistic write (e.g.
      // when a clear alias was sent) — refresh local state to match.
      const canonical = session.modelOverride ?? null;
      // The override belongs to the session that was PATCHed, so apply it there
      // even if the user has since switched away.
      setterFor(conversationId)((s) => ({
        ...(s.sessionModelOverride === model ? { sessionModelOverride: canonical } : {}),
        ...(effort !== undefined && s.sessionReasoningEffort === previousEffort
          ? { sessionReasoningEffort: session.reasoningEffort ?? null }
          : {}),
      }));
    }
  },

  setCostControlMode: async (mode, targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId } = target.state;
    if (!conversationId) return;
    const previous = target.state.costControlModeOverride;
    // Routing and a pinned model are mutually exclusive: the server's routing
    // guard skips whenever model_override is set, so turning routing ON must
    // also clear this session's pinned model (in the SAME PATCH) — otherwise
    // the old pick (e.g. Opus from the new-chat picker) would win and the judge
    // would never run. Mirrors the new-chat dialog's mutual exclusion. Only
    // clear when a model is actually pinned, so toggling routing on a
    // model-less (e.g. SDK) session doesn't emit a spurious model-cleared change.
    const previousModel = target.state.sessionModelOverride;
    const clearModel = mode === "on" && previousModel != null;
    // Pin the target: these are this conversation's switches, and the PATCH can
    // outlive a switch away. Resolving the target afterwards would leave a
    // backgrounded conversation showing an optimistic value the server rejected,
    // with no re-bind on return to correct it.
    const patchSet = setterFor(conversationId);
    // Optimistic flip so the pill responds instantly; the PATCH
    // response (or the rollback below) is the settled truth.
    patchSet({
      costControlModeOverride: mode,
      ...(clearModel ? { sessionModelOverride: null } : {}),
    });
    try {
      const session = await updateSession(conversationId, {
        costControlModeOverride: mode,
        ...(clearModel ? { modelOverride: null } : {}),
      });
      patchSet({
        costControlModeOverride: session.costControlModeOverride ?? null,
        ...(clearModel ? { sessionModelOverride: session.modelOverride ?? null } : {}),
      });
    } catch (err) {
      // Roll back so neither control claims a state the server never persisted.
      // A disposed entry makes this a no-op, which is the only case worth
      // skipping — there is no state left to correct.
      patchSet({
        costControlModeOverride: previous,
        ...(clearModel ? { sessionModelOverride: previousModel } : {}),
      });
      throw err;
    }
  },

  setSubagentRouting: async (mode, targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId } = target.state;
    if (!conversationId) return;
    const previous = target.state.subagentRoutingOverride;
    // Optimistic write so the select responds instantly; the PATCH response
    // (or the rollback below) is the settled truth. Unlike the session's own
    // routing switch this never touches `model_override` — it governs the
    // sub-agents' models, not this session's.
    // Pinned for the same reason as `setCostControlMode` — see there.
    const patchSet = setterFor(conversationId);
    patchSet({ subagentRoutingOverride: mode });
    try {
      const session = await updateSession(conversationId, { subagentRoutingOverride: mode });
      patchSet({ subagentRoutingOverride: session.subagentRoutingOverride ?? null });
    } catch (err) {
      patchSet({ subagentRoutingOverride: previous });
      throw err;
    }
  },

  refreshSessionOverrides: async (targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId } = target.state;
    if (!conversationId) return;
    let session: Session;
    try {
      // Deliberately NOT through `queryClient` — the two switches this reads
      // are plain DB columns, but writing the reply into the shared
      // ``["session", id]`` cache would replace the refreshed snapshot every
      // other surface reads with one the server did not refresh, dropping the
      // runner-backed `model_options` the model picker renders from.
      session = await getSessionSlim(conversationId);
    } catch {
      // Transient (server/runner blip) — keep what we have rather than
      // resetting the switches to their defaults.
      return;
    }
    if (targetId === undefined && get().conversationId !== conversationId) return;
    target.write({
      costControlModeOverride: session.costControlModeOverride ?? null,
      subagentRoutingOverride: session.subagentRoutingOverride ?? null,
    });
  },

  setCodexPlanMode: async (enabled, targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId } = target.state;
    if (!conversationId) return;
    const previous = target.state.codexPlanMode;
    // Pinned for the same reason as `setCostControlMode` — see there.
    const patchSet = setterFor(conversationId);
    patchSet({ codexPlanMode: enabled });
    try {
      const session = await updateSession(conversationId, { codexPlanMode: enabled });
      patchSet({ codexPlanMode: codexPlanModeFromSession(session) });
    } catch (err) {
      patchSet({ codexPlanMode: previous });
      throw err;
    }
  },

  setClaudePermissionMode: async (mode, targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId } = target.state;
    if (!conversationId) return;
    const previous = target.state.claudePermissionMode;
    // Pinned for the same reason as `setCostControlMode` — see there.
    const patchSet = setterFor(conversationId);
    // Optimistic, then reconciled against the mode the server confirms the
    // pane landed on — which may differ from what was asked.
    patchSet({ claudePermissionMode: mode });
    try {
      const session = await updateSession(conversationId, { claudePermissionMode: mode });
      patchSet({ claudePermissionMode: claudePermissionModeFromSession(session) ?? "" });
    } catch (err) {
      patchSet({ claudePermissionMode: previous });
      throw err;
    }
  },

  setCodexApprovalMode: async (mode, targetId) => {
    const target = actionTarget(get, targetId);
    const { conversationId } = target.state;
    if (!conversationId) return;
    // Only native observations update this label. A late acknowledgement or
    // failed request must not overwrite a newer terminal/client setting.
    try {
      await setCodexNextTurnPermissions(conversationId, mode);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new Error(
        "The next-turn permission request has an unknown outcome and may have applied. The picker shows the last native-observed setting. Use Stop separately for urgent restrictions.",
        { cause: error },
      );
    }
  },

  loadMoreHistory: async (sessionId, options) => {
    const conversationId = sessionId ?? get().conversationId;
    const conversation = sessionId ? conversationRegistry.peek(sessionId)?.getState() : get();
    if (!conversation) return;
    const { oldestItemId, loadingMoreHistory, hasMoreHistory, historyGeneration } = conversation;
    if (!conversationId || !oldestItemId || loadingMoreHistory || !hasMoreHistory) return;
    // Pin the originating conversation: this page belongs to it, and it may be
    // backgrounded before the fetch lands. Resolving the target afterwards would
    // strand `loadingMoreHistory: true` on it — and since a live entry is never
    // re-bound on return, that guard would then no-op every future scroll-up.
    const pageEntry = conversationRegistry.peek(conversationId);
    const pageScope = transcriptReaderScope();
    const pageSet = setterFor(conversationId);
    pageSet({ loadingMoreHistory: true });
    // Drop the result if the window was reset while this page was in flight
    // (navigate away-and-back, rebind hydration, reconnect re-hydrate): the
    // page is cursor-relative to the OLD window, and prepending it into the
    // new one would invert order or rewind the cursor past a silent gap.
    //
    // Backgrounding is NOT staleness — only disposal (the entry is gone, so
    // nothing to fix) or a generation bump (the window moved under us).
    const stale = (): boolean =>
      isConversationDisposed(conversationId) ||
      conversationRegistry.peek(conversationId) !== pageEntry ||
      transcriptReaderScope() !== pageScope ||
      (setterForState(conversationId)?.historyGeneration ?? historyGeneration) !==
        historyGeneration;
    try {
      const { items, hasMore } = await fetchSessionItemsPage(conversationId, {
        olderThan: oldestItemId,
        limit: options?.limit,
        signal: options?.signal,
      });
      // Fetch during the gesture, but let the reader defer the layout change during a fling.
      if (options?.beforeCommit && !options.signal?.aborted && !stale())
        await options.beforeCommit();
      if (stale()) return;
      if (options?.signal?.aborted) {
        pageSet({ loadingMoreHistory: false });
        return;
      }
      const newBlocks = itemsToBlocks(items);
      pageSet((state) => {
        // Rebind hydration resets the cursor to the fresh window's top while
        // keeping scrolled-up blocks, so an older page can overlap — dedupe.
        const seen = new Set(
          state.blocks.map((b) => b.ctx.itemId).filter((iid): iid is string => Boolean(iid)),
        );
        const unique = newBlocks.filter((b) => !b.ctx.itemId || !seen.has(b.ctx.itemId));
        return {
          blocks: [...unique, ...state.blocks],
          hasMoreHistory: hasMore,
          oldestItemId: items[0]?.id ?? state.oldestItemId,
          historyWindowStartPosition: earlierHistoryPosition(
            state.historyWindowStartPosition,
            items[0]?.position,
          ),
          loadingMoreHistory: false,
        };
      });
      if (!stale() && items[0]?.position !== undefined)
        recordTranscriptLoadedRange(conversationId, items[0].position, items[0].id, pageScope);
    } catch (error) {
      // A stale failure must not disable scroll-up on the NEW window.
      if (stale()) return;
      // A new gesture may retry a temporary outage. Automatic readers must
      // stop, and a deleted cursor still requires a fresh window.
      const retryable =
        options?.readerGesture &&
        (error instanceof TypeError ||
          (error instanceof ApiError &&
            (error.status >= 500 || error.status === 429 || error.status === 408)));
      pageSet({
        loadingMoreHistory: false,
        ...(options?.signal?.aborted || retryable ? {} : { hasMoreHistory: false }),
      });
      if (retryable && !options?.signal?.aborted)
        toast.error("Couldn't load earlier messages. Scroll up to retry.");
    }
  },
});

const applicationStore = createStore<ChatState>(() => createChatState(readActiveChat));
/** App-wide commands and queues; reading this channel never subscribes panes to the focused transcript. */
export const chatApplication = {
  getState: applicationStore.getState,
  subscribe: applicationStore.subscribe,
};

let lastApplication: ChatState | undefined;
let lastConversation: ConversationState | undefined;
let lastSnapshot: ChatState;

/** Standalone callers select the active registry entry without copying stream writes into another store. */
function readActiveChat(): ChatState {
  const app = applicationStore.getState();
  const conversation = app.conversationId
    ? conversationRegistry.peek(app.conversationId)?.getState()
    : undefined;
  if (app !== lastApplication || conversation !== lastConversation) {
    lastApplication = app;
    lastConversation = conversation;
    lastSnapshot = conversation ? { ...app, ...conversation } : app;
  }
  return lastSnapshot;
}

const listeners = new Set<(state: ChatState, previous: ChatState) => void>();
let publishedSnapshot = readActiveChat();
function publishActiveChat() {
  const previous = publishedSnapshot;
  const next = readActiveChat();
  if (next === previous) return;
  publishedSnapshot = next;
  for (const listener of listeners) listener(next, previous);
}
applicationStore.subscribe(publishActiveChat);
const publishIfActive = (id: string) => {
  if (applicationStore.getState().conversationId === id) publishActiveChat();
};
conversationRegistry.subscribe(publishIfActive);
conversationRegistry.subscribeDisposed(publishIfActive);

const chatApi: StoreApi<ChatState> = {
  ...applicationStore,
  getState: readActiveChat,
  subscribe: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
export const useChatStore: UseBoundStore<StoreApi<ChatState>> = Object.assign(
  <T = ChatState>(select: (state: ChatState) => T = (state) => state as unknown as T) =>
    useStore(chatApi, select),
  chatApi,
);

// ── Store-action setter ──────────────────────────────────
//
// The store's own actions (`send`, `stop`, the picker setters, `loadMoreHistory`)
// write a mix of conversation-scoped and app-global state, and they all mean
// "the conversation on screen". Route their patches so conversation keys reach
// that conversation's entry — which is where the state actually lives — and
// app-global keys stay on the root store.
//
// Declared after the store because it closes over `useChatStore`; hoisting makes
// it available to the actions above, which only ever run after module init.
function setActive(partial: Partial<ChatState> | ((state: ChatState) => Partial<ChatState>)): void {
  const active = conversationRegistry.getActive();
  if (active === null) {
    // Landing route (`/`): no entry exists yet because the session hasn't been
    // created. Buffer conversation-scoped writes on the root store so the
    // landing composer's optimistic bubble renders immediately; `switchTo` /
    // `ensureBoundSession` adopt them into the new entry once it exists (see
    // `adoptPreSessionState`). Dropping them here would make the first message
    // of a new chat vanish until the server echoed it back.
    rootSetState(partial as Parameters<typeof rootSetState>[0]);
    return;
  }
  entrySetter(active)(partial);
}

// ── Internal helpers ─────────────────────────────────────

export function isCompactControl(
  harness: string | null | undefined,
  text: string,
  files?: File[],
): boolean {
  return (
    (harness === "codex-native" || harness === "claude-sdk" || harness === "pi-native") &&
    !files?.length &&
    text.trim() === "/compact"
  );
}

export function rejectBusyCompact(conversationId: string | null): boolean {
  const state = conversationId === null ? undefined : setterForState(conversationId);
  if (state?.sessionHarness === "claude-sdk" || state?.sessionHarness === "pi-native") return false;
  if (state?.status !== "streaming" && state?.sessionStatus !== "running") return false;
  toast.error("Compact is disabled while a chat is in progress", { richColors: true });
  return true;
}

interface QueueTarget {
  queueBinding?: string | null;
  queueOwner?: string;
}

type QueueContext = Pick<Session, "hostId" | "workspace" | "workspaceRevision" | "queueBinding">;
const REVIEW_TARGET = "Chat target changed. Review before sending.";
class QueueTargetError extends Error {}

function recordedTarget({ queueBinding, queueOwner }: QueueTarget): QueueTarget {
  // An unchanged retry must never inherit a target learned after the first submit.
  return { queueBinding, queueOwner };
}

function captureQueueTarget(session?: Session): QueueTarget {
  if (session?.queueBinding === undefined) return {};
  const queueOwner = draftPersistenceScope();
  return {
    queueBinding: queueOwner ? readQueueBinding(session.queueBinding) : null,
    ...(queueOwner ? { queueOwner } : {}),
  };
}

function targetMatches(target: QueueTarget, context?: QueueContext) {
  const binding = readQueueBinding(target.queueBinding);
  if (target.queueOwner !== undefined && target.queueOwner !== draftPersistenceScope())
    return false;
  if (binding === undefined) return context?.queueBinding === undefined;
  return !!binding && !!target.queueOwner && (!context || binding === context.queueBinding);
}

function requireQueueTarget(target: QueueTarget, authority: string, context?: QueueContext) {
  if (authority !== sessionMetadataAuthority() || !targetMatches(target, context))
    throw new QueueTargetError(REVIEW_TARGET);
}

/** An evicted detail or a partial sidebar row cannot establish legacy compatibility. */
async function verifyLegacyQueue(
  message: QueueTarget & { conversationId: string },
  authority: string,
  context?: QueueContext,
) {
  requireQueueTarget(message, authority, context);
  if (message.queueBinding !== undefined) return context;
  const session = await getSessionSlim(message.conversationId);
  if (session.id !== message.conversationId || session.queueBinding !== undefined)
    throw new QueueTargetError(REVIEW_TARGET);
  return session;
}

function queuedWorkspaceContext(sessionId: string) {
  const session = queryClient?.getQueryData<Session>(["session", sessionId]);
  const hostId =
    session?.hostId ?? setterForState(sessionId)?.sessionHostId ?? getDirectSessionHost(sessionId);
  return {
    ...captureQueueTarget(session),
    ...(hostId ? { hostId } : {}),
    ...(session?.workspace ? { workspaceRoot: session.workspace } : {}),
    ...(session?.workspaceRevision ? { workspaceRevision: session.workspaceRevision } : {}),
  };
}

function holdForTargetReview(message: QueuedMessage, deliveryError = REVIEW_TARGET): QueuedMessage {
  return { ...message, requiresRetry: true, requiresTargetReview: true, deliveryError };
}

/** Check the whole shelf, including non-head drafts and failed rows that never auto-flush. */
export function queuedMessageForTarget(
  message: QueuedMessage,
  context?: QueueContext,
): QueuedMessage {
  if (message.requiresTargetReview) return message;
  if (
    (message.queueOwner && message.queueOwner !== draftPersistenceScope()) ||
    (message.author && !ownSubmission(message.author))
  )
    return holdForTargetReview(message);
  if (message.serverState === "accepted" && message.queueBinding === undefined) return message;
  if (serverOwnsMessageQueue() && !message.queueBinding) return holdForTargetReview(message);
  const workspaceChanged =
    !!context &&
    ((message.hostId !== undefined &&
      context.hostId !== undefined &&
      message.hostId !== context.hostId) ||
      (message.workspaceRoot !== undefined &&
        context.workspace !== undefined &&
        message.workspaceRoot !== context.workspace) ||
      (!!context.workspaceRevision && message.workspaceRevision !== context.workspaceRevision));
  if (workspaceChanged)
    return holdForTargetReview(message, "Workspace changed. Review before sending.");
  return targetMatches(message, context) ? message : holdForTargetReview(message);
}

/** A conflict can also be transient. Only a fresh match permits retrying the original input. */
async function needsTargetReview(message: QueuedMessage, error: unknown): Promise<boolean> {
  if (error instanceof QueueTargetError) return true;
  if (!(error instanceof ApiError && error.status === 409)) return false;
  const id = message.conversationId;
  const key = ["session", id];
  const client = queryClient;
  const previous = client?.getQueryData<Session>(key);
  const entry = conversationRegistry.peek(id);
  const before = entry?.getState();
  const authority = sessionMetadataAuthority();
  const isCurrent = () =>
    authority === sessionMetadataAuthority() &&
    client === queryClient &&
    client?.getQueryData(key) === previous &&
    conversationRegistry.peek(id) === entry &&
    entry?.getState().abortController === before?.abortController &&
    entry?.getState().historyGeneration === before?.historyGeneration;
  let applied = false;
  let session: Session;
  try {
    session = await getSessionSlim(id, {
      signal: AbortSignal.timeout(ACTIVE_SESSION_STATUS_RECONCILE_TIMEOUT_MS),
      routingGuard: {
        isCurrent,
        onApplied: () => {
          applied = true;
        },
      },
    });
  } catch {
    // Keep the draft for review if the server cannot confirm the destination.
    return true;
  }
  if (!applied || !isCurrent()) return true;
  // Slim metadata omits usage and history. Only refresh the composer's destination.
  if (previous) {
    const { hostId, workspace, workspaceRevision, queueBinding } = session;
    client?.setQueryData(key, { ...previous, hostId, workspace, workspaceRevision, queueBinding });
  }
  return !!queuedMessageForTarget(message, session).requiresTargetReview;
}

function reviewQueueTarget(
  message: QueuedMessage,
  context: QueueContext | undefined = queryClient?.getQueryData<Session>([
    "session",
    message.conversationId,
  ]),
) {
  if (message.requiresTargetReview) return false;
  const checked = queuedMessageForTarget(message, context);
  if (!checked.requiresTargetReview) return true;
  setActive((state) => ({
    queuedMessages: state.queuedMessages.map((item) =>
      item.conversationId === message.conversationId ? queuedMessageForTarget(item, context) : item,
    ),
  }));
  toast.info(checked.deliveryError);
  return false;
}

/** Hold a refused offline send until releaseHostHeldMessages runs. */
function holdSendForHost(
  conversationId: string,
  notice: string,
  message: Omit<QueuedMessage, "queueId" | "conversationId">,
): void {
  const selected = selectedQueueSends.get(conversationId)?.get(message.stableId ?? "")?.message;
  const held: QueuedMessage = {
    ...queuedWorkspaceContext(conversationId),
    ...selected,
    ...message,
    queueId: selected?.queueId ?? `q_${randomUUID()}`,
    conversationId,
    requiresRetry: false,
    waitingForHost: true,
  };
  setActive((s) => {
    const at = s.queuedMessages.findIndex(
      (m) => m.conversationId === conversationId && !m.waitingForHost,
    );
    const index = at === -1 ? s.queuedMessages.length : at;
    return {
      queuedMessages: [...s.queuedMessages.slice(0, index), held, ...s.queuedMessages.slice(index)],
    };
  });
  setterFor(conversationId)((s) => {
    const last = s.blocks[s.blocks.length - 1];
    if (last?.type === "error" && last.code === HOST_OFFLINE_CODE) return {};
    return { blocks: [...s.blocks, makeClientErrorBlock(notice, HOST_OFFLINE_CODE)] };
  });
}

function queuedSendOptions(
  message: QueuedMessage,
  batchOrder?: ReadonlyMap<string, number>,
): SendOptions & { stableId: string } {
  const stableId = message.stableId ?? randomUUID().replace(/-/g, "");
  return {
    command: message.command,
    replyDraft: message.replyDraft,
    expectedHostId: message.hostId,
    queuedInput: message,
    stableId,
    pinnedConversationId: message.conversationId,
    onError: (error, reason) => {
      setActive((s) => {
        if (s.queuedMessages.some((m) => m.queueId === message.queueId)) return {};
        // Keep failed sends in batch order, ahead of newly queued messages.
        const index = s.queuedMessages.findIndex(
          (m) =>
            m.conversationId === message.conversationId &&
            (!m.requiresRetry ||
              (batchOrder?.get(m.queueId) ?? -1) > (batchOrder?.get(message.queueId) ?? -1)),
        );
        const at = index === -1 ? s.queuedMessages.length : index;
        return {
          queuedMessages: [
            ...s.queuedMessages.slice(0, at),
            {
              ...message,
              stableId,
              requiresRetry: true,
              awaitingReceipt: reason === "pending" || undefined,
              ...(reason ? { deliveryError: error } : {}),
              ...(reason === "target" ? { requiresTargetReview: true } : {}),
            },
            ...s.queuedMessages.slice(at),
          ],
        };
      });
      setterFor(message.conversationId)((s) => ({
        blocks: [...s.blocks, makeClientErrorBlock(error, "")],
      }));
      releaseSelectedQueueSend(message.conversationId, stableId);
    },
  };
}

interface NativePreviewContentOperation extends NativePreviewContentUpdate {
  pendingUserMessages: PendingUserMessage[];
  dismissStartup: boolean;
}

type Setter = ((
  partial: Partial<ChatState> | ((state: ChatState) => Partial<ChatState>),
) => void) & {
  nativePreviewContent?: (operation: NativePreviewContentOperation) => boolean;
};
type Getter = () => ChatState;

// App-global fields and the provisional landing composer have no conversation entry.
const rootSetState = applicationStore.setState;

// ── Origin-wide stream slots ─────────────────────────────
//
// One held slot == one live stream this tab is counted for against the shared,
// cross-tab cap (see `streamSlots`). Keyed by conversation id.
const heldStreamSlots = new Map<string, StreamSlot>();

/**
 * Take an origin-wide stream slot for `id` before opening its stream.
 *
 * Tries for a free slot; if the origin is saturated, reclaims one of THIS tab's
 * own background streams (LRU, unpinned) and retries — awaiting the reclaimed
 * slot's release so the freed lock is observable before the re-check, rather
 * than racing it and over-evicting. Returns whether a slot is now held.
 *
 * Returns false when no slot can be reclaimed; the caller catches up through
 * snapshots while retrying without opening another connection.
 */
async function acquireStreamSlot(id: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (heldStreamSlots.has(id)) return true; // rebinding a still-slotted stream
  let slot = await getStreamSlotManager().tryAcquire();
  // Inherently sequential: each iteration must fully release a reclaimed slot
  // (so the freed lock is observable) before re-checking, or we'd over-evict.
  /* eslint-disable no-await-in-loop */
  while (slot === null) {
    if (signal?.aborted) return false;
    const evictedId = conversationRegistry.evictLruEvictable(id);
    if (evictedId === null) break;
    const evictedSlot = heldStreamSlots.get(evictedId);
    if (evictedSlot !== undefined) {
      heldStreamSlots.delete(evictedId);
      await evictedSlot.release();
    }
    slot = await getStreamSlotManager().tryAcquire();
  }
  /* eslint-enable no-await-in-loop */
  if (signal?.aborted) {
    await slot?.release();
    return false;
  }
  if (slot !== null) heldStreamSlots.set(id, slot);
  return slot !== null;
}

/** Hand back `id`'s stream slot when its stream ends (pump exits / disposed). */
function releaseStreamSlot(id: string): void {
  const slot = heldStreamSlots.get(id);
  if (slot === undefined) return;
  heldStreamSlots.delete(id);
  void slot.release();
}

// ── Conversation entries ─────────────────────────────────
//
// The streaming machinery (`bindStream`, `startStreamPump`, `pumpStreamEvents`,
// the reconcile helpers) is already threaded on `(set, get)`, so pointing it at
// a conversation entry instead of the root store is a matter of handing it a
// different pair. These build that pair.
//
// Reads see the entry's own state merged under the root store's app-global
// fields and actions, so existing code that calls e.g. `get().send(...)` keeps
// working. Writes are split by key: conversation state goes to the entry,
// app-global state to the root store.

/**
 * Whether a conversation is no longer live — evicted, released, or never bound.
 *
 * This is the **liveness** check the streaming machinery runs to decide whether
 * to keep pumping, reconnecting, and writing. It replaced
 * `get().conversationId !== id`, which conflated "still loaded?" with "on
 * screen?" — the same question only while one conversation could be open, and
 * the reason a background pump used to exit at its first reconnect check.
 *
 * Being backgrounded is explicitly NOT a reason to stop: a background stream
 * must keep applying events and must keep reconciling across the ingress'
 * ~5-minute stream recycle, or it goes silently stale.
 */
function isConversationDisposed(id: string): boolean {
  const entry = conversationRegistry.peek(id);
  return entry === undefined || entry.disposed;
}

/**
 * Whether a live entry is actually still current — stream open, snapshot loaded.
 *
 * Registry membership alone does NOT mean "up to date". `startStreamPump` clears
 * `abortController` when it stops for good (a terminal 401/403/404, or `[DONE]`),
 * and a failed `bindStream` leaves `conversationLoadError` set; neither releases
 * the entry. Treating those as live means returning to the conversation paints
 * whatever it held when the stream died and never reopens it — stale until the
 * next send. `switchTo` rebinds when this is false; `ensureBoundSession` makes
 * the same check before POSTing.
 */
function isConversationStreamCurrent(id: string): boolean {
  const entry = conversationRegistry.peek(id);
  if (entry === undefined || entry.disposed) return false;
  const state = entry.getState();
  return (
    state.abortController !== null &&
    !state.abortController.signal.aborted &&
    state.conversationLoadError === null
  );
}

/**
 * Tear down an entry's stream, keeping the entry itself alive.
 *
 * Needed before re-binding a live entry: a failed snapshot leaves
 * `conversationLoadError` set while its pump is still running (`bindStream`
 * catches the error without aborting), so binding again would strand the old
 * pump — two subscribers on one entry, double-applying any delta that carries no
 * item id to dedupe on. Aborting ends the reconnect loop and cancels the
 * in-flight fetch; `bindStream` installs the replacement controller.
 */
function abortConversationStream(entry: ConversationEntry): void {
  const { abortController } = entry.getState();
  if (abortController === null) return;
  abortController.abort();
  entry.setState({ abortController: null });
}

/** A conversation's state if it is still live, else `null`. */
function setterForState(conversationId: string): ChatState | null {
  const entry = conversationRegistry.peek(conversationId);
  return entry === undefined ? null : entryGetter(entry)();
}

/** State and writer for a queue's conversation; omitted means the visible one. */
function queueTarget(
  get: Getter,
  conversationId: string | undefined,
): { state: ChatState; write: Setter } | null {
  if (conversationId === undefined || conversationId === get().conversationId) {
    return { state: get(), write: setActive };
  }
  const state = setterForState(conversationId);
  return state === null ? null : { state, write: setterFor(conversationId) };
}

/** Preserve legacy active-chat calls while allowing a docked pane to pin its target. */
function actionTarget(get: Getter, conversationId?: string): { state: ChatState; write: Setter } {
  if (conversationId === undefined) return { state: get(), write: setActive };
  const state = setterForState(conversationId);
  if (state === null) throw new Error("Conversation is not loaded");
  return { state, write: setterFor(conversationId) };
}

type LiveSettingField = "reasoningEffort" | "modelOverride";

/** One live pick of a session setting, sharing the confirmed value with overlapping picks. */
interface LiveSettingPick {
  confirm: (value: string | null) => void;
  confirmed: () => string | null;
  done: () => void;
}

/** Last server-confirmed value of each session setting that has picks in flight. */
const confirmedLiveSettings = new Map<string, { value: string | null; picks: number }>();

/**
 * Track a live pick of *field*, starting from *current* when no other pick is in flight.
 *
 * An overlapping pick's optimistic value may never apply, so it is not a fallback.
 */
function trackLiveSettingPick(
  conversationId: string,
  field: LiveSettingField,
  current: string | null,
): LiveSettingPick {
  const key = `${conversationId}:${field}`;
  let entry = confirmedLiveSettings.get(key);
  if (entry === undefined) {
    entry = { value: current, picks: 0 };
    confirmedLiveSettings.set(key, entry);
  }
  entry.picks += 1;
  const tracked = entry;
  return {
    confirm: (value) => {
      tracked.value = value;
    },
    confirmed: () => tracked.value,
    done: () => {
      tracked.picks -= 1;
      if (tracked.picks === 0) confirmedLiveSettings.delete(key);
    },
  };
}

/**
 * Read a session setting after a refused change.
 *
 * The server orders and rolls back live settings changes, so its value is the
 * settled one; an earlier optimistic pick may never have applied. If the lookup
 * fails, fall back to the last value the server confirmed.
 */
async function readSettledSession(conversationId: string) {
  try {
    return await getSessionSlim(conversationId);
  } catch {
    return undefined;
  }
}

function settledSessionSetting(
  session: Session | undefined,
  field: LiveSettingField,
  pick: LiveSettingPick,
): string | null {
  if (!session) return pick.confirmed();
  const value = session[field] ?? null;
  pick.confirm(value);
  return value;
}

/**
 * A setter for a specific conversation, or a no-op when it is no longer live.
 *
 * Late-settling send work (a denied POST, a failure) must land on the
 * conversation it was sent to — not on whatever the user has since switched to.
 * `setActive` would write the visible conversation, which is how a stale
 * failure could clobber an unrelated chat's composer state.
 */
function setterFor(conversationId: string | null): Setter {
  if (conversationId === null) return () => {};
  const entry = conversationRegistry.peek(conversationId);
  if (entry === undefined) return () => {};
  return entrySetter(entry);
}

/**
 * Move conversation state written before a session existed onto its new entry.
 *
 * The landing composer renders an optimistic bubble the moment the user hits
 * send, which is before `createSession` returns — so those writes land on the
 * root store (see `setActive`). This hands them to the entry, so the bubble
 * survives the transition instead of being replaced by the entry's empty
 * initial state.
 */
function adoptPreSessionState(entry: ConversationEntry): void {
  const root = useChatStore.getState() as unknown as Record<string, unknown>;
  const buffered: Record<string, unknown> = {};
  const initial = createInitialConversationState() as unknown as Record<string, unknown>;
  for (const key of Object.keys(initial)) {
    const value = root[key];
    // Only carry values that actually differ from a cold start, so an unrelated
    // field can't be pinned to whatever the previous conversation left behind.
    if (value !== undefined && value !== initial[key]) buffered[key] = value;
  }
  if (Object.keys(buffered).length > 0) {
    entry.setState(buffered as Partial<ConversationState>);
  }
}

/** Read an entry's conversation state as if it were the whole `ChatState`. */
function entryGetter(entry: ConversationEntry): Getter {
  return () =>
    ({
      ...applicationStore.getState(),
      ...entry.getState(),
      // The root's `conversationId` names what's ON SCREEN. For an entry it
      // must name the entry itself, so code reading `get().conversationId`
      // sees the conversation it is working on, not the one being viewed.
      conversationId: entry.id,
    }) as ChatState;
}

/**
 * Write to an entry, routing app-global keys to the root store.
 *
 * The split is by key rather than by caller because streaming code can write
 * mixed app and conversation patches. `conversationId` is dropped: an entry's
 * identity is fixed, and letting a patch move it would silently retarget the
 * stream.
 */
function entrySetter(entry: ConversationEntry): Setter {
  const set: Setter = (partial) => {
    const state = entryGetter(entry)();
    let patch = typeof partial === "function" ? partial(state) : partial;
    if (
      (patch.blocks || patch.pendingUserMessages) &&
      (sessionUpdatesSocket.supportsTranscripts() ||
        (patch.blocks ?? state.blocks).some((block) => block.ctx.position !== undefined) ||
        (patch.pendingUserMessages ?? state.pendingUserMessages).some(
          (pending) => pending.position !== undefined,
        ))
    ) {
      patch = {
        ...patch,
        ...normalizeTranscript(state, {
          blocks: patch.blocks ?? state.blocks,
          pendingUserMessages: patch.pendingUserMessages ?? state.pendingUserMessages,
        }),
      };
    }
    if (
      state.interruptRequest &&
      patch.interruptRequest === undefined &&
      ((patch.activeResponse !== undefined &&
        (patch.activeResponse?.state !== "streaming" ||
          patch.activeResponse.responseId !== state.interruptRequest.responseId)) ||
        patch.sessionStatus === "idle" ||
        patch.sessionStatus === "failed" ||
        patch.sessionStatus === "waiting")
    )
      patch = { ...patch, interruptRequest: null };
    const conversationPatch: Record<string, unknown> = {};
    const appPatch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (key === "conversationId") continue;
      if (isConversationStateKey(key)) conversationPatch[key] = value;
      else appPatch[key] = value;
    }
    if (Object.keys(appPatch).length > 0) {
      // Root store directly: this half is app-global by construction, and going
      // through the routing wrapper would re-split it.
      rootSetState(appPatch as unknown as Parameters<typeof rootSetState>[0]);
    }
    if (Object.keys(conversationPatch).length > 0) {
      entry.setState(conversationPatch as Partial<ConversationState>);
    }
  };
  set.nativePreviewContent = (operation) => {
    const state = entry.getState();
    if (entry.disposed || state.pendingUserMessages !== operation.pendingUserMessages) return false;
    const blocks = replaceNativePreviewContent(state.blocks, operation);
    if (!blocks) return false;
    entry.setState({
      blocks,
      ...(operation.dismissStartup
        ? { mcpStartup: null, mcpStartupLaunch: { ...state.mcpStartupLaunch, dismissed: true } }
        : {}),
    });
    return true;
  };
  return set;
}

/**
 * Bind a conversation's live stream WITHOUT making it the on-screen
 * conversation, so a side chat can stream in its Workspace-rail tab beside the
 * still-active main chat. The cold path of `switchTo` minus
 * `setActive`/`publishActiveChat` — it hydrates the entry and opens its stream,
 * but the root projection (what `useChatStore` reads) keeps pointing at the main
 * chat; a side-chat surface reads the child entry via `useConversationEntryState`.
 *
 * No-op when the entry is already live and healthy (stream bound or still
 * loading), and for a blank or client-only (temp) id. When a prior attempt left
 * the entry with a load error, it is released and re-bound so a failed side chat
 * can recover on retry (a plain membership check would strand it forever).
 *
 * @param id Conversation id to stream, e.g. a side-chat child.
 */
export async function ensureConversationStreamed(id: string): Promise<void> {
  if (queryClient === null || id === "" || isTempConvId(id)) return;
  const existing = conversationRegistry.peek(id);
  if (existing !== undefined) {
    // Reuse only while a load is in flight (guards a double-bind) or the stream
    // is actually live. A non-reconnectable `server_closed` tears down the
    // controller WITHOUT setting a load error, so an error-free entry can still
    // be dead — reusing it would strand a remounted pane on stale state. This
    // mirrors switchTo's `isConversationStreamCurrent` liveness gate.
    if (isConversationStreamCurrent(id)) return;
    abortConversationStream(existing);
  }
  const entry = conversationRegistry.acquire(id);
  entry.setState({
    loadingConversation: entry.getState().blocks.length === 0,
    conversationLoadError: null,
  });
  await bindStream(id, entrySetter(entry), entryGetter(entry), true);
}

// Route `useChatStore.setState` so a conversation-scoped write reaches the
// active entry rather than the root store's projection of it.
//
// Without this, a caller that reaches for the store directly — the load-test
// harness, the test suite's ~230 state seeds — would write to the projection and
// have it silently overwritten by the next mirror. Wrapping the store's own
// setter keeps `useChatStore.setState({ blocks })` meaning what it always meant:
// "set the visible conversation's blocks".
useChatStore.setState = ((partial: unknown, replace?: boolean) => {
  const patch =
    typeof partial === "function"
      ? (partial as (s: ChatState) => Partial<ChatState>)(useChatStore.getState())
      : (partial as Partial<ChatState>);
  // A patch that names a conversation makes it the active one, binding an entry
  // if needed. Production reaches this through `switchTo`; this covers the
  // direct-store callers (the load-test harness, the test suite's state seeds),
  // for which "set conversationId and some blocks" has always meant "make this
  // the conversation being viewed".
  if ("conversationId" in patch) {
    const nextId = patch.conversationId ?? null;
    if (nextId !== useChatStore.getState().conversationId) {
      rootSetState({ conversationId: nextId } as Parameters<typeof rootSetState>[0]);
      conversationRegistry.setActive(nextId);
      if (nextId !== null) {
        conversationRegistry.acquire(nextId);
        // A default-valued patch may not notify; project the new entry even then.
        publishActiveChat();
      }
    }
  }
  const active = conversationRegistry.getActive();
  if (active === null || replace === true) {
    return rootSetState(partial as Parameters<typeof rootSetState>[0], replace as never);
  }
  const conversationPatch: Record<string, unknown> = {};
  const appPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (isConversationStateKey(key)) conversationPatch[key] = value;
    else appPatch[key] = value;
  }
  if (Object.keys(appPatch).length > 0) {
    rootSetState(appPatch as unknown as Parameters<typeof rootSetState>[0]);
  }
  if (Object.keys(conversationPatch).length > 0) {
    // Active and scoped readers select this same entry.
    entrySetter(active)(conversationPatch as Partial<ConversationState>);
  }
}) as typeof useChatStore.setState;

// A side chat's queue drains off its own entry, since no page effect watches it.
const entryDrainedQueues = new Set<string>();
const scheduledEntryFlushes = new Set<string>();
function watchEntryQueue(conversationId: string): void {
  if (useChatStore.getState().queuedMessages.some((m) => m.conversationId === conversationId)) {
    entryDrainedQueues.add(conversationId);
  }
}
function scheduleEntryFlush(id: string): void {
  if (!entryDrainedQueues.has(id) || scheduledEntryFlushes.has(id)) return;
  scheduledEntryFlushes.add(id);
  // Defer past the current write so a send's own state changes can't flush twice.
  queueMicrotask(() => {
    scheduledEntryFlushes.delete(id);
    const { queuedMessages, maybeFlushQueuedHead } = useChatStore.getState();
    if (queuedMessages.some((m) => m.conversationId === id)) maybeFlushQueuedHead(id);
    else entryDrainedQueues.delete(id);
  });
}
conversationRegistry.subscribe(scheduleEntryFlush);
// Queue edits (release, delete, reorder, a failed send's return) land on the root, not the entry.
useChatStore.subscribe((state, previous) => {
  if (state.queuedMessages === previous.queuedMessages) return;
  for (const id of entryDrainedQueues) scheduleEntryFlush(id);
});
// Without a live entry there's no status to watch; the queue waits until the side chat reopens.
conversationRegistry.subscribeDisposed((id) => entryDrainedQueues.delete(id));

type NativeModelFamily = "claude" | "codex";

/**
 * Resolve the native model family from a session snapshot.
 *
 * The wrapper label is authoritative. Custom YAML agents carry no
 * presentation label, so for label-less sessions the resolved harness is the
 * fallback — mirroring the composer capability gates, so a custom
 * codex-native session keeps its reported model in the composer label.
 *
 * :param session: Session snapshot from the API.
 * :returns: ``"claude"`` / ``"codex"`` for native sessions, else ``null``.
 */
function nativeModelFamilyForSession(
  session: Pick<Session, "labels" | "harness">,
): NativeModelFamily | null {
  const wrapper = session.labels?.["triune.wrapper"];
  switch (wrapper) {
    case "claude-code-native-ui":
      return "claude";
    case "codex-native-ui":
      return "codex";
    default:
      return wrapper == null && session.harness === "codex-native" ? "codex" : null;
  }
}

/**
 * Ensure the store has a bound session with a live SSE stream, creating
 * one if there is no conversation yet. Returns the session id. Shared by
 * `send` and `sendSlashCommand` so the two POST entry points can't drift
 * in how they create or rebind sessions.
 *
 * :param agentId: Agent to create a fresh session for when none exists,
 *     e.g. ``"ag_abc123"``.
 * :param set: zustand setter.
 * :param get: zustand getter.
 * :param opts: Optional callbacks; ``onConversationCreated`` fires with
 *     the new session id the moment it's known (for eager URL promotion).
 * :param pinnedConversationId: Session id captured at send submit time,
 *     e.g. ``"conv_abc123"``; the send routes here even after a session
 *     switch. ``null`` / ``undefined`` falls back to the live
 *     ``conversationId`` (brand-new-chat path).
 * :param onSessionResolved: Fires with the new session id the instant
 *     ``createSession`` returns — BEFORE the id is published to the store, so
 *     the caller can move its send-chain slot onto the real id before any other
 *     send can resolve that id and key an empty chain. See `enterSendChain`.
 * :returns: The bound session id.
 * :raises Error: Re-raises a ``conversationLoadError`` if a needed rebind
 *     of an existing session fails to establish the stream.
 */
async function ensureBoundSession(
  agentId: string,
  get: Getter,
  opts?: SendOptions,
  pinnedConversationId?: string | null,
  onSessionResolved?: (sessionId: string) => void,
): Promise<string> {
  // Use the session pinned at submit time so a queued send still targets
  // where it was composed, not wherever the user switched to meanwhile.
  // Null/undefined → live id: the brand-new-chat path where the session is
  // created here (a late read also avoids a duplicate create on the chain).
  let sessionId = pinnedConversationId ?? get().conversationId;

  if (sessionId === null) {
    // Brand-new-session path. Create empty (the route accepts
    // initial_items but we don't use them — see migration plan R13:
    // initial_items dispatch synchronously inside create_session,
    // before we can subscribe to /stream, so early events can be
    // missed). Bind the stream FIRST, then post the first message.
    const session = await createSession(agentId, []);
    sessionId = session.id;
    // Register the create_session span (see interactionTelemetry). This path
    // sends no host params, so the server always makes an external ("computer")
    // session — managed sandboxes are created by the New Chat dialog, which
    // registers itself.
    markSessionCreated(sessionId, "computer");
    // Claim the send chain for this id NOW, while it is still private to this
    // call. Everything below publishes it (the store write, the navigate
    // callback, the sidebar invalidation) and awaits network work, so a send
    // issued from here on resolves this id — and would find an empty chain and
    // overtake us if our slot were still under the new-session key.
    onSessionResolved?.(sessionId);
    await bindOnlyOnlineRunner(sessionId);
    const entry = conversationRegistry.acquire(sessionId);
    // The landing composer's optimistic bubble (and any status it set) was
    // buffered on the root store because no entry existed yet — hand it over
    // before anything else writes, so the bubble survives the transition.
    adoptPreSessionState(entry);
    // Set boundAgentId/Name from the returned record so the picker doesn't
    // briefly flicker through `null` before bindStream's getSession resolves.
    entry.setState({
      boundAgentId: session.agentId,
      boundAgentName: session.agentName,
      loadingConversation: true,
    });
    useChatStore.setState({ conversationId: sessionId });
    conversationRegistry.setActive(sessionId);
    publishActiveChat();
    opts?.onConversationCreated?.(sessionId);
    queryClient?.invalidateQueries({ queryKey: ["conversations"] });
    await bindStream(sessionId, entrySetter(entry), entryGetter(entry));
  } else {
    const streamCurrent = isConversationStreamCurrent(sessionId);
    const entry = conversationRegistry.acquire(sessionId);
    if (!streamCurrent) {
      // The SSE pump is gone or the last bind failed — most commonly an HTTP
      // intermediary closed the connection on idle, or this conversation was
      // evicted and re-acquired. POSTing without a live pump would queue the
      // message, run the turn, and publish events into an empty subscriber set;
      // the user would never see the response. Rebind first, and fail loud if
      // the rebind itself can't establish the stream.
      //
      // Tear the old pump down first. A snapshot failure leaves
      // `conversationLoadError` set while its pump is STILL OPEN (`bindStream`
      // catches the snapshot error without aborting the controller), so
      // rebinding blind would replace the stored controller and leave two
      // subscribers on one entry — and deltas with no item id, which nothing can
      // dedupe, would then apply twice.
      abortConversationStream(entry);
      entry.setState({ conversationLoadError: null });
      await bindStream(sessionId, entrySetter(entry), entryGetter(entry));
      const loadError = entry.getState().conversationLoadError;
      if (loadError !== null) throw loadError;
    }
  }

  return sessionId;
}

// A resolution can arrive before we ever see the request, leaving no card
// to protect against a late snapshot. Only a live re-park reopens that id.
const resolvedElicitations = new WeakMap<ConversationEntry, Set<string>>();

// An explicit verdict can arrive after expiry, including in the same frame.
function canSettleQuestion(
  block: ElicitationBlock,
  event: Extract<StreamEvent, { type: "elicitation_resolved" }>,
): boolean {
  return (
    event.action !== undefined &&
    block.response?.reason === "unanswered" &&
    Boolean(block.askUserQuestion) &&
    isCodexElicitation(block)
  );
}

// A parent receives only the action. Its own successful POST can fill in the
// answer while this exact mirror still exists. A receipt supersedes it.
const acceptedQuestionMirrors = new WeakMap<
  NonNullable<ElicitationBlock["response"]>,
  ElicitationBlock
>();

/**
 * Parse a session snapshot's `pending_elicitations` payloads into
 * renderable elicitation blocks.
 *
 * Funnels each raw event dict through the same SSE parser + BlockStream
 * reducer the live path uses, so an ApprovalCard renders identically
 * whether the prompt arrived live, on cold load, or via the reconnect
 * reconcile. Entries that fail to parse are skipped (same policy as the
 * live stream: an unrecognized event must not break the chat).
 */
function pendingElicitationBlocksFromSnapshot(session: Session): AnyBlock[] | undefined {
  if (!session.pendingElicitations) return undefined;
  const entry = conversationRegistry.peek(session.id);
  const resolved = entry && resolvedElicitations.get(entry);
  const seen = new Set<string>();
  const events: StreamEvent[] = [];
  for (const raw of session.pendingElicitations) {
    const evt = parseEvent("response.elicitation_request", raw);
    if (evt?.type !== "elicitation_request" || resolved?.has(evt.elicitationId)) continue;
    if (seen.has(evt.elicitationId)) continue;
    seen.add(evt.elicitationId);
    events.push(evt);
  }
  return events.length > 0 ? new BlockStream().reduceSync(events) : [];
}

const PENDING_ELICITATION_REPAIR_DELAYS = [250, 500, 1000] as const;
interface PendingElicitationRepair {
  count: number;
  authority: string;
  updateCount: (count: number) => void;
}
const pendingElicitationRepairs = new WeakMap<ConversationEntry, PendingElicitationRepair>();

/** A new sidebar frame can represent a replacement even when the count is unchanged. */
export function observePendingElicitationCount(id: string, count: number): void {
  const entry = conversationRegistry.peek(id);
  if (!entry) return;
  const authority = sessionMetadataAuthority();
  const previous = pendingElicitationRepairs.get(entry);
  if (previous?.authority === authority) {
    previous.updateCount(count);
    return;
  }
  if (count <= 0 || !conversationRegistry.isVisible(id)) return;
  let attempts = 0;
  let running = false;
  let stopWaiting: (() => void) | undefined;
  const stillMissing = () =>
    conversationRegistry.peek(id) === entry &&
    sessionMetadataAuthority() === authority &&
    repair.count > 0 &&
    conversationRegistry.isVisible(id) &&
    (attempts === 0 ||
      captureElicitationIdsByStatus(entry.getState().blocks).pending.size < repair.count);
  const schedule = () => {
    if (running) return;
    const delay = PENDING_ELICITATION_REPAIR_DELAYS[attempts];
    if (delay === undefined || !stillMissing()) {
      stopWaiting?.();
      if (pendingElicitationRepairs.get(entry) === repair) pendingElicitationRepairs.delete(entry);
      return;
    }
    if (entry.getState().loadingConversation) {
      if (stopWaiting) return;
      const unsubscribe = conversationRegistry.subscribe((changedId) => {
        if (changedId === id && !entry.getState().loadingConversation) schedule();
      });
      const unsubscribeDisposed = conversationRegistry.subscribeDisposed((disposedId) => {
        if (disposedId === id) stopWaiting?.();
      });
      stopWaiting = () => {
        unsubscribe();
        unsubscribeDisposed();
        stopWaiting = undefined;
      };
      return;
    }
    stopWaiting?.();
    running = true;
    setTimeout(() => void read(), delay);
  };
  const read = async () => {
    try {
      if (stillMissing() && !entry.getState().loadingConversation) {
        attempts++;
        await reconcilePendingElicitations(id, repair);
      }
    } finally {
      running = false;
      schedule();
    }
  };
  const repair: PendingElicitationRepair = {
    authority,
    count,
    updateCount(next) {
      repair.count = next;
      attempts = 0;
      schedule();
    },
  };
  pendingElicitationRepairs.set(entry, repair);
  // Briefly defer to the transcript, then make a bounded series of fresh reads.
  schedule();
}

/**
 * Reconcile pending ApprovalCards against a fresh session snapshot.
 *
 * Recover prompts the live feed missed and reconcile prompts that settled
 * while the tab was hidden. Preserve deliveries newer than the snapshot.
 *
 * @param id - Conversation/session id to reconcile.
 */
async function reconcilePendingElicitations(
  id: string,
  repair?: PendingElicitationRepair,
): Promise<void> {
  const entry = conversationRegistry.peek(id);
  if (!entry) return;
  const before = captureElicitationIdsByStatus(entry.getState().blocks);
  const authority = sessionMetadataAuthority();
  const isCurrent = () =>
    conversationRegistry.peek(id) === entry && sessionMetadataAuthority() === authority;
  let session: Session;
  try {
    if (repair) {
      // A metadata read already in flight could have started before the count changed.
      session = await getSessionSlim(id, { routingGuard: { isCurrent, onApplied: () => {} } });
    } else {
      if (!queryClient) return;
      session = await queryClient.fetchQuery({
        queryKey: ["session", id],
        queryFn: () => getSessionSlim(id),
        staleTime: 0,
        retry: false,
      });
    }
  } catch {
    return;
  }
  // Liveness, not foreground: every live conversation reconciles, so a
  // background one that missed `response.elicitation_resolved` doesn't keep
  // showing a card that was already answered elsewhere. Gating on the visible
  // conversation made a background reconcile fetch the snapshot and discard it.
  if (!isCurrent() || session.id !== id) return;
  if (repair && (repair.count === 0 || !conversationRegistry.isVisible(id))) return;
  const pending = pendingElicitationBlocksFromSnapshot(session);
  if (!pending) return;
  // Only a complete replacement set can retire a pending card. A lagging
  // snapshot must not dismiss a form that the user is still editing.
  if (repair && pending.length !== repair.count) before.pending.clear();
  setterFor(id)((s) => {
    const blocks = reconcileElicitationBlocks(
      s.blocks,
      pending,
      before.pending,
      before.autoResolved,
      before.cards,
    );
    return blocks ? { blocks } : {};
  });
}

/**
 * Show pending MCP startup only until live assistant text supersedes it.
 * Shared by SSE and snapshots so late progress cannot resurrect the band.
 * Settled failures/cancellations remain setup diagnostics, not chat content.
 */
function activeMcpStartup(
  servers: Record<string, McpServerStartup> | null | undefined,
  dismissed: boolean,
): Record<string, McpServerStartup> | null {
  if (dismissed || !servers) return null;
  const anyStarting = Object.values(servers).some((r) => r.status === "starting");
  return anyStarting ? servers : null;
}

function updateMcpStartupLaunch(
  launch: ConversationState["mcpStartupLaunch"],
  pending: boolean,
): ConversationState["mcpStartupLaunch"] {
  return pending === launch.pending
    ? launch
    : { pending, dismissed: pending ? false : launch.dismissed };
}

/** Joined requests may predate live text, so they cannot prove a new launch. */
function mcpStartupBeforeSnapshot(
  id: string,
  state: Pick<ConversationState, "mcpStartupLaunch"> | null,
): ConversationState["mcpStartupLaunch"] | undefined {
  if (queryClient?.getQueryState(["session", id])?.fetchStatus === "fetching") return undefined;
  return state?.mcpStartupLaunch;
}

function mcpStartupSnapshotPatch(
  session: Session,
  state: Pick<ConversationState, "mcpStartupLaunch">,
  launchBeforeFetch: ConversationState["mcpStartupLaunch"] | undefined,
): Pick<ConversationState, "mcpStartup" | "mcpStartupLaunch"> {
  // Fresh text creates a new latch object; older snapshots cannot rearm it.
  const launch =
    state.mcpStartupLaunch === launchBeforeFetch
      ? updateMcpStartupLaunch(state.mcpStartupLaunch, session.terminalPending ?? false)
      : state.mcpStartupLaunch;
  return {
    mcpStartupLaunch: launch,
    mcpStartup: activeMcpStartup(session.mcpStartup, launch.dismissed),
  };
}

/**
 * Store fields derived from the session's agent binding, computed from a
 * session snapshot.
 *
 * Shared by `bindStream` (cold load / rebind) and the
 * `session.agent_changed` refresh so the two paths can't drift on which
 * fields describe "what agent/harness is this session on". Most
 * importantly `isNativeTerminalSession`: native-terminal wrappers
 * (claude-native / codex-native) defer user-message persistence to the
 * transcript round-trip, so the `session.status` handler must not clear
 * their optimistic bubbles on a transient idle — a stale `false` here
 * after an in-place sdk→native agent switch is exactly the
 * "first message disappears then reappears" bug.
 *
 * Deliberately excludes turn-lifecycle state (`sessionStatus`,
 * `pendingUserMessages`, `blocks`) and usage counters — those are owned
 * by their own SSE events and must not be clobbered by a late snapshot.
 */
function sessionStartupPending(session: Session): boolean {
  return (
    session.labels?.["triune.startup"] === "pending" ||
    (session.labels?.["triune.startup"] === "ready" &&
      (session.pendingInputs ?? []).some(
        (input) =>
          !input.handedOver &&
          !input.sentMidTurn &&
          input.communication?.kind !== "system" &&
          input.communication?.delivery_state !== "failed",
      ))
  );
}

function sessionHasRetainedInputs(session: Session): boolean {
  return (
    session.labels?.["triune.startup_inputs_retained"] === "true" ||
    session.labels?.["triune.peer_failures_retained"] === "true"
  );
}

function sessionBindingPatch(
  session: Session,
  state: Pick<
    ConversationState,
    | "mcpStartupLaunch"
    | "sessionModelSeeded"
    | "hasStartupInputReceipts"
    | "llmModel"
    | "sessionModelOverride"
    | "sandboxActionDismissed"
    | "workspaceSwitching"
    | "workspaceObservation"
  >,
  launchBeforeFetch: ConversationState["mcpStartupLaunch"] | undefined,
): Pick<
  ChatState,
  | "isNativeTerminalSession"
  | "nativeVendorOwnsModel"
  | "sessionModelSeeded"
  | "boundAgentId"
  | "boundAgentName"
  | "llmModel"
  | "pendingModelChange"
  | "sessionModelOverride"
  | "sessionHarness"
  | "subAgentName"
  | "costControlModeOverride"
  | "subagentRoutingOverride"
  | "codexPlanMode"
  | "claudePermissionMode"
  | "codexApprovalMode"
  | "contextWindow"
  | "gitBranch"
  | "codexModelOptions"
  | "terminalPending"
  | "sandboxStatus"
  | "sandboxActionDismissed"
  | "startupPending"
  | "hasStartupInputReceipts"
  | "mcpStartup"
  | "mcpStartupLaunch"
> {
  const retainModelSeed = state.sessionModelSeeded && session.llmModel == null;
  return {
    ...sessionWorkspacePatch(state, session),
    isNativeTerminalSession: isNativeTerminalSessionFn(session),
    // Native wrapper whose model lives in the vendor TUI (no Triune picker):
    // qwen/goose/cursor/pi/opencode. nativeModelFamilyForSession is non-null
    // only for claude-/codex-native, which keep the composer model label.
    nativeVendorOwnsModel:
      isNativeTerminalSessionFn(session) && nativeModelFamilyForSession(session) === null,
    boundAgentId: session.agentId,
    boundAgentName: session.agentName,
    llmModel: retainModelSeed ? state.llmModel : (session.llmModel ?? null),
    sessionModelSeeded: retainModelSeed,
    pendingModelChange: null,
    sessionModelOverride: retainModelSeed
      ? state.sessionModelOverride
      : (session.modelOverride ?? null),
    sessionHarness: session.harness ?? null,
    subAgentName: session.subAgentName ?? null,
    costControlModeOverride: session.costControlModeOverride ?? null,
    subagentRoutingOverride: session.subagentRoutingOverride ?? null,
    codexPlanMode: codexPlanModeFromSession(session),
    claudePermissionMode: isNativeTerminalSessionFn(session)
      ? (claudePermissionModeFromSession(session) ?? "")
      : "",
    codexApprovalMode: isCodexNativeSession(session)
      ? (codexApprovalModeFromSession(session) ?? "")
      : "",
    contextWindow: session.contextWindow ?? null,
    gitBranch: session.gitBranch ?? null,
    codexModelOptions: session.codexModelOptions ?? [],
    terminalPending: session.terminalPending ?? false,
    sandboxStatus: session.sandboxStatus ?? null,
    // A reload that shows the launch moved on ends the dismissal of its last warning.
    sandboxActionDismissed:
      session.sandboxStatus?.stage === "action_required" ? state.sandboxActionDismissed : null,
    // "ready" with saved inputs left: a native first input awaits its transcript
    // receipt, and the server still saves new messages behind it.
    startupPending: sessionStartupPending(session),
    hasStartupInputReceipts: state.hasStartupInputReceipts || sessionHasRetainedInputs(session),
    ...mcpStartupSnapshotPatch(session, state, launchBeforeFetch),
  };
}

/**
 * Re-derive the agent-binding-dependent store state from a fresh session
 * snapshot, after a `session.agent_changed` SSE event.
 *
 * The change happens without a navigation, so the URL-driven
 * `switchTo`/`bindStream` path never re-runs; this is the only thing
 * that updates the store's binding state. Fetches through the shared `["session", id]` query key with
 * `staleTime: 0` so the React-query consumers (header, pickers) get the
 * fresh snapshot too. No-op when the session changed mid-fetch or the
 * fetch fails (transient — any later rebind re-derives from scratch).
 *
 * @param id - Conversation/session id whose binding changed.
 */
async function refreshSessionBinding(id: string): Promise<void> {
  if (queryClient === null) return;
  const entry = conversationRegistry.peek(id);
  const authority = sessionMetadataAuthority();
  const launchBeforeFetch = mcpStartupBeforeSnapshot(id, setterForState(id));
  let session: Session;
  try {
    session = await queryClient.fetchQuery({
      queryKey: ["session", id],
      queryFn: () => getSessionSlim(id),
      staleTime: 0,
      retry: false,
    });
  } catch {
    return;
  }
  if (!entry || entry.disposed || session.id !== id || sessionMetadataAuthority() !== authority)
    return;
  void queryClient?.invalidateQueries({ queryKey: ["skills", id] });
  // Apply to the conversation this refresh was for, not whichever is on screen:
  // an agent switch in a backgrounded conversation must still re-derive its
  // binding (most importantly `isNativeTerminalSession`, which gates the
  // optimistic-bubble lifecycle). `setterFor` no-ops once it is evicted.
  setterFor(id)((s) => sessionBindingPatch(session, s, launchBeforeFetch));
}

/** Project authorized accepted peer receipts before block grouping. */
function snapshotTranscriptBlocks(
  id: string,
  items: ConversationItem[],
  session: Session,
): AnyBlock[] {
  const server = getTriuneServerIdentity();
  const viewer = getCurrentUserId();
  if (!server || !viewer) return itemsToBlocks(items);
  const scope = { server, viewer, conversationId: id };
  const receipts = (session.pendingInputs ?? []).flatMap((input) => {
    const receipt = pendingPeerReceiptPlacement(
      {
        item_id: input.itemId,
        pending_id: input.pendingId,
        position: input.position,
        created_at: input.createdAtS,
        content: input.content,
        communication: input.communication,
      },
      scope,
    );
    return receipt ? [receipt] : [];
  });
  if (!receipts.length) return itemsToBlocks(items);
  const projected = projectPeerReceipts(items, receipts, scope);
  const aliases = new Map<string, string[]>();
  for (const [alias, itemId] of projected.aliases) {
    if (alias === itemId) continue;
    aliases.set(itemId, [...(aliases.get(itemId) ?? []), alias]);
  }
  return itemsToBlocks(projected.items).map((block) => {
    const itemAliases = block.ctx.itemId ? aliases.get(block.ctx.itemId) : undefined;
    return itemAliases ? { ...block, ctx: { ...block.ctx, aliases: itemAliases } } : block;
  });
}

function updatePeerDelivery(
  communication: MessageCommunication | undefined,
  messageId: string,
  deliveryState: "failed" | "unknown" | "queued",
): MessageCommunication | undefined {
  if (
    communication?.kind !== "peer" ||
    communication.message_id !== messageId ||
    communication.delivery_state === "confirmed" ||
    (communication.delivery_state === "failed" && deliveryState !== "queued") ||
    (communication.delivery_state === "unknown" && deliveryState === "queued") ||
    communication.delivery_state === deliveryState
  )
    return communication;
  return { ...communication, delivery_state: deliveryState };
}

async function refreshIncomingPeerReceipt(id: string, messageId: string): Promise<void> {
  const entry = conversationRegistry.peek(id);
  const server = getTriuneServerIdentity();
  const viewer = getCurrentUserId();
  if (!entry || !server || !viewer) return;
  const generation = entry.getState().historyGeneration;
  const signal = entry.getState().abortController?.signal;
  let session: Session;
  try {
    session = await getSessionSlim(id, { signal });
  } catch (error) {
    if (!signal?.aborted) console.warn("Could not refresh peer delivery receipt", error);
    return;
  }
  if (
    session.id !== id ||
    signal?.aborted ||
    conversationRegistry.peek(id) !== entry ||
    entry.getState().historyGeneration !== generation ||
    getTriuneServerIdentity() !== server ||
    getCurrentUserId() !== viewer
  )
    return;
  if (sessionHasRetainedInputs(session)) {
    entrySetter(entry)((state) => ({
      hasStartupInputReceipts: true,
      startupPending: state.startupPending && sessionStartupPending(session),
    }));
    refreshStartupInputReceipts(id);
  }
  const input = session.pendingInputs?.find((candidate) => candidate.itemId === messageId);
  if (!input) return;
  const receipt = pendingPeerReceiptPlacement(
    {
      item_id: input.itemId,
      pending_id: input.pendingId,
      position: input.position,
      created_at: input.createdAtS,
      content: input.content,
      communication: input.communication,
    },
    { server, viewer, conversationId: id },
  );
  if (!receipt) return;
  entrySetter(entry)((state) => {
    // A native echo or a newer delivery event can arrive while the read is in flight.
    const alreadyLoaded = state.blocks.some((block) => block.ctx.itemId === messageId);
    return {
      ...(alreadyLoaded ? {} : { blocks: upsertCanonicalItem(state.blocks, receipt.item) }),
      startupPending: state.startupPending && sessionStartupPending(session),
    };
  });
}

/**
 * Start the session SSE stream, kick off the pump in the background
 * once the stream connects, then fetch metadata plus the most recent
 * page of item history and merge it into state.blocks.
 *
 * Order matters per the migration plan §R1 ("stream-then-snapshot
 * race") — start the stream request FIRST so events emitted during
 * the history fetch window have a live-tail request to land on.
 * Do not await the stream response before loading the snapshot:
 * proxies can delay SSE headers until data arrives, and pending
 * elicitations must still replay on refresh while the stream is
 * connecting. Dedupe by item id on merge so stream-delivered
 * persisted items don't double-render alongside hydrated ones.
 */
async function bindStream(
  id: string,
  write: Setter,
  get: Getter,
  hydratePending = false,
): Promise<void> {
  const readerScope = transcriptReaderScope();
  const authority = sessionMetadataAuthority();
  const fetcher = getTriuneHostConfig().fetcher;
  let expectedRouting = sessionRoutingSnapshot(id);
  const boundEntry = conversationRegistry.peek(id);
  racedNativeModelOptions.delete(id);
  get().abortController?.abort();
  const controller = new AbortController();
  write({ abortController: controller });
  const stateBeforeFetch = get();
  const cursorBeforeFetch = conversationSynchronization(controller).cursor;
  const launchBeforeFetch = mcpStartupBeforeSnapshot(id, stateBeforeFetch);
  const ownsBinding = () =>
    !boundEntry?.disposed &&
    conversationRegistry.peek(id) === boundEntry &&
    get().abortController === controller;
  const sameAuthority = () =>
    transcriptReaderScope() === readerScope &&
    sessionMetadataAuthority() === authority &&
    getTriuneHostConfig().fetcher === fetcher;
  const current = () => !controller.signal.aborted && ownsBinding() && sameAuthority();
  // Routing fences bootstrap publication; established attempts own live routing.
  const bootstrapCurrent = () => current() && sessionRoutingSnapshot(id) === expectedRouting;
  const settleBinding = () => {
    if (ownsBinding()) write({ abortController: null, loadingConversation: false });
    controller.abort();
  };
  controller.signal.addEventListener("abort", settleBinding, { once: true });
  const routingGuard: SessionRoutingGuard = {
    isCurrent: bootstrapCurrent,
    onApplied: (receipt) => {
      if (!ownsBinding() || controller.signal.aborted || !sameAuthority()) return;
      const routing = sessionRoutingSnapshot(id);
      if (
        !receipt ||
        (receipt.authority === authority &&
          receipt.fetcher === fetcher &&
          receipt.before === expectedRouting &&
          receipt.after === routing)
      )
        expectedRouting = routing;
    },
  };
  const set: Setter = (patch) => {
    if (current()) write(patch);
  };
  const recheckingTurn = hasRetainedBusyTurn(stateBeforeFetch);
  if (recheckingTurn) void reconcileActiveSessionStatus(id, controller, set, get, true);
  const ignoredNativeMessageIds = new Set<string>();
  nativePreviewTombstonesByController.set(controller, ignoredNativeMessageIds);
  let bootstrapSnapshot: Promise<Session> | undefined;
  const readBootstrapSnapshot = () => {
    if (queryClient === null) throw new Error("chatStore.bindStream: queryClient not initialized");
    return (bootstrapSnapshot ??= queryClient
      .fetchQuery({
        queryKey: ["session", id],
        queryFn: () => getSessionSlim(id, { refreshState: true, routingGuard }),
        staleTime: 0,
        retry: false,
      })
      .then((session) => {
        if (!applySessionMetadataRouting(session, routingGuard) || !bootstrapCurrent())
          throw Object.assign(new Error("Session metadata binding changed"), {
            name: "AbortError",
          });
        return session;
      }));
  };
  let observing = false;
  let multiplexed = false;
  let observingAtBind = false;
  let initialStreamOpened!: () => void;
  const initialStreamReady = new Promise<void>((resolve) => {
    initialStreamOpened = resolve;
  });
  controller.signal.addEventListener("abort", initialStreamOpened, { once: true });
  try {
    // Resolve metadata before a replay captures its scope, including standalone
    // cold opens. The same snapshot hydrates bootstrap after subscription.
    if (
      getSessionHost(id) === null &&
      get().transcriptCheckpoint?.scope !== transcriptCursorScope(id)
    ) {
      try {
        await readBootstrapSnapshot();
        if (!bootstrapCurrent()) return settleBinding();
        // The registered resolver reuses this cached child metadata and walks
        // any still-unresolved ancestors before the pump captures its host.
        const routing = resolveSessionHost(id, { routingGuard });
        if (routing) await routing;
      } catch (err) {
        if (bootstrapCurrent()) {
          set({
            loadingConversation: false,
            conversationLoadError: err instanceof Error ? err : new Error(String(err)),
          });
        }
        return;
      }
      if (!bootstrapCurrent()) return settleBinding();
    }

    multiplexed =
      typeof WebSocket !== "undefined"
        ? await sessionUpdatesSocket.negotiateTranscript(controller.signal)
        : false;
    const mayObserve =
      typeof document === "undefined" ||
      (document.visibilityState !== "hidden" &&
        (multiplexed || !navigator.locks || document.hasFocus()));
    observingAtBind =
      mayObserve && (multiplexed || (await acquireStreamSlot(id, controller.signal)));
    const initialSlot = !multiplexed && observingAtBind ? heldStreamSlots.get(id) : undefined;
    if (!bootstrapCurrent()) {
      if (initialSlot && heldStreamSlots.get(id) === initialSlot) releaseStreamSlot(id);
      return;
    }
    const observationSlot = (slot: StreamSlot): StreamSlot => ({
      release: async () => {
        if (heldStreamSlots.get(id) === slot) heldStreamSlots.delete(id);
        await slot.release();
      },
    });

    // The binding and retained model outlive individual observation attempts.
    // A hidden browser releases its lock; visible over-budget panes use the same
    // bounded replay and exact-input dedupe as reconnects.
    void observeConversationStream({
      signal: controller.signal,
      multiplexed: () => sessionUpdatesSocket.supportsTranscripts(),
      subscribeTransportChanges: (changed) => sessionUpdatesSocket.subscribeCapabilities(changed),
      initialSlot: initialSlot ? observationSlot(initialSlot) : undefined,
      priority: () => (conversationRegistry.isFocused(id) ? 2 : 1),
      acquire: async (signal) => {
        if (!(await acquireStreamSlot(id, signal))) return null;
        return observationSlot(heldStreamSlots.get(id)!);
      },
      pump: (observation, resumed, sharedSocket) =>
        startStreamPump(
          id,
          controller,
          set,
          get,
          ignoredNativeMessageIds,
          resumed,
          observation,
          initialStreamOpened,
          sharedSocket,
        ),
      catchUp: (signal) =>
        reconcileOnReconnect(id, set, get, ignoredNativeMessageIds, true, false, undefined, signal),
    }).finally(() => {
      initialStreamOpened();
      controller.signal.removeEventListener("abort", initialStreamOpened);
      settleBinding();
    });

    observing = true;
  } finally {
    if (!observing) settleBinding();
  }

  // Background tabs can miss the `response.elicitation_resolved` SSE event
  // (browser throttling), so a pending ApprovalCard that was answered on
  // another surface (e.g. the native-terminal popup) would stay stuck until
  // a refresh. When the tab becomes visible again, reconcile against a fresh
  // snapshot so any no-longer-pending card flips to resolved. Removed when
  // the stream unbinds (abort), so it never leaks across conversations.
  if (typeof document !== "undefined") {
    const onVisible = (): void => {
      if (document.visibilityState === "visible") void reconcilePendingElicitations(id);
    };
    document.addEventListener("visibilitychange", onVisible);
    controller.signal.addEventListener("abort", () => {
      document.removeEventListener("visibilitychange", onVisible);
    });
  }

  // Snapshot the session metadata and hydrate the most recent page of
  // item history. The pump may have already pushed blocks by the time
  // this resolves — dedupe by item id.
  // Always refetch the snapshot on bind. A cached session snapshot can
  // be stale after the agent commits new items while the user is viewing
  // another conversation; reusing it drops messages until a page refresh.
  // The pane decides whether to fetch older pages after this initial window renders.
  // `retry: false` because the most common failure here is "invalid conv
  // id in URL" (not transient).
  if (queryClient === null) {
    throw new Error("chatStore.bindStream: queryClient not initialized");
  }
  // A negotiated subscription must register before the authoritative item read.
  if (multiplexed && observingAtBind) await initialStreamReady;
  if (!current()) return settleBinding();
  const snapshotSet: Setter = (patch) => {
    if (bootstrapCurrent()) set(patch);
  };
  try {
    if (multiplexed && stateBeforeFetch.transcriptCheckpoint?.scope === transcriptCursorScope(id)) {
      set({ loadingConversation: false });
      return;
    }
    const versionedBootstrap =
      multiplexed && observingAtBind && sessionUpdatesSocket.supportsVersionedFeed();
    if (stateBeforeFetch.blocks.length > 0 && !versionedBootstrap) {
      // Reobserve the existing window without clearing older loaded pages or
      // replaying a send/scroll intent through a loading-state remount.
      const sessionSnapshot =
        bootstrapSnapshot ?? (recheckingTurn ? readBootstrapSnapshot() : undefined);
      await reconcileOnReconnect(
        id,
        snapshotSet,
        get,
        ignoredNativeMessageIds,
        !observingAtBind,
        false,
        sessionSnapshot
          ? {
              session: sessionSnapshot,
              todosBeforeFetch: stateBeforeFetch.todos,
              launchBeforeFetch,
              statusBeforeFetch: recheckingTurn ? stateBeforeFetch : undefined,
            }
          : undefined,
      );
      set({ loadingConversation: false });
      return;
    }
    // Paint the newest page before the mounted pane measures its content.
    const [session, page] = await Promise.all([
      readBootstrapSnapshot(),
      versionedBootstrap
        ? Promise.resolve({ items: [], hasMore: false })
        : fetchSessionItemsPage(id, { limit: INITIAL_WINDOW_ITEMS }),
    ]);
    if (!current()) return settleBinding();
    if (!bootstrapCurrent()) {
      set({ loadingConversation: false });
      return;
    }
    const canonicalReplayWon =
      versionedBootstrap || conversationSynchronization(controller).cursor !== cursorBeforeFetch;
    const items = canonicalReplayWon ? [] : page.items;
    const snapshotNativeMessageIds = nativeCompletedMessageIds(items);
    snapshotNativeMessageIds.forEach((messageId) => ignoredNativeMessageIds.add(messageId));

    // The session row's reasoning_effort is the server's truth; the harness
    // catalog only gates whether a control is shown. Read the family from cache
    // so hydration never waits on /v1/harnesses, and keep the server's value
    // when no catalog has loaded yet rather than blanking a real setting.
    const cachedFamily = cachedEffortFamilyForSession(session);
    const canApplyEffort =
      cachedFamily === undefined ? true : supportsEffortControl(session, cachedFamily);
    const effectiveEffort = canApplyEffort ? (session.reasoningEffort ?? null) : null;

    const snapshotBlocks = snapshotTranscriptBlocks(id, items, session);
    void reconcileHeldQueue(id, snapshotBlocks, session);
    // Replay outstanding elicitation prompts from the snapshot.
    // The live SSE stream has no buffer, so a prompt that fired
    // before this chat was opened wouldn't render otherwise.
    const pendingElicitationBlocks = pendingElicitationBlocksFromSnapshot(session) ?? [];
    const oldestItemId = items[0]?.id ?? null;
    const unsentDraft = hydratePending
      ? unsentSendToRestore(id, items, session.pendingInputs)
      : null;
    snapshotSet((state) => {
      const currentBlocks = refreshItemPositions(
        withoutNativePreviews(state.blocks, snapshotNativeMessageIds),
        snapshotBlocks,
      );
      const bindingPatch = sessionBindingPatch(session, state, launchBeforeFetch);
      const racedOptions = racedNativeModelOptions.get(id);
      const catalogWonBindRace =
        bindingPatch.codexModelOptions.length === 0 && (racedOptions?.length ?? 0) > 0;
      const effectiveBindingPatch = catalogWonBindRace
        ? { ...bindingPatch, codexModelOptions: racedOptions! }
        : bindingPatch;
      const seenItemIds = new Set(
        currentBlocks.map((b) => b.ctx.itemId).filter((iid): iid is string => Boolean(iid)),
      );
      const unique = snapshotBlocks.filter((b) => !b.ctx.itemId || !seenItemIds.has(b.ctx.itemId));
      // Dedupe against any elicitation blocks already produced by
      // the live pump (the snapshot may race ahead of or behind
      // the SSE event — match by elicitationId).
      const seenElicitationIds = new Set(
        currentBlocks
          .filter((b): b is typeof b & { type: "elicitation" } => b.type === "elicitation")
          .map((b) => b.elicitationId),
      );
      const uniquePendingElicitations = pendingElicitationBlocks.filter(
        (b) => b.type !== "elicitation" || !seenElicitationIds.has(b.elicitationId),
      );
      // Synthesize a visible error block when the session failed and no error
      // block was already produced by itemsToBlocks. The `response.error` SSE
      // event is transient (published to the in-memory session stream which
      // has no replay), so clients that connect after the task has already
      // failed never receive it. `last_task_error` on the snapshot is the
      // durable equivalent — use it to ensure the failure reason is always
      // visible on historical load.
      // Pending elicitations land after the historical blocks (and any
      // live blocks the pump already inserted) so the ApprovalCard
      // appears at the bottom of the chat — same position the live
      // stream would have given it.
      // A cold bind prepends the snapshot to whatever the pump already pushed:
      // the entry has no window of its own yet. (The cache-window merge
      // branches that used to live here served the transcript LRU's revisit
      // path, which no longer exists — a revisit finds a live entry and never
      // re-binds.)
      const allBlocks = withWaitingInputs(
        [
          ...unique,
          ...withoutRebuiltUserInputCards(currentBlocks, unique),
          ...uniquePendingElicitations,
        ],
        session,
        new Set(stateBeforeFetch.blocks.map((block) => block.ctx.itemId)),
      );
      const lastTaskError = session.lastTaskError;
      // The marked history item can account for its own saved error, but cannot
      // hide an independent status error that has no transcript item.
      const hasErrorBlock = allBlocks.some(
        (block) =>
          block.type === "error" &&
          (!block.peerDeliveryIssue ||
            (lastTaskError != null &&
              (lastTaskError.item_id
                ? block.ctx.itemId === lastTaskError.item_id
                : block.code === lastTaskError.code && block.message === lastTaskError.message))),
      );
      // Decide the optimistic user bubbles to render after this bind, and
      // (on cold load) keep the per-conversation stash consistent.
      //
      // Rebind (``hydratePending=false``): the live ``pendingUserMessages``
      // are authoritative — keep them untouched. Deduping/merging here would
      // flink the live bubble; they clear via the consumed FIFO path.
      //
      // Cold load (``hydratePending=true``): the server's ``pending_inputs``
      // is the source of truth for queued-but-unpersisted messages — replay
      // ALL of it (the viewer's own and collaborators' alike). The only
      // client-side additions are the bubbles ``switchTo`` restored from
      // the stash: own sends whose POST hadn't settled at navigate-away,
      // which the server can't replay because it hasn't been told about
      // them yet. A restored bubble the server turns out to know
      // after all (its record landed while the POST response was still in
      // transit) is dropped in favor of its content-identical
      // ``pending_inputs`` twin: the server entry carries the durable
      // pending id, so the eventual consumed event clears it precisely —
      // keeping both would double-render and strand one of them.
      const toPending = (p: PendingInput): PendingUserMessage => ({
        tempId: p.pendingId,
        ...(p.sentMidTurn ? { sentMidTurn: true } : {}),
        ...(p.inConversation ? { inConversation: true } : {}),
        ...(p.itemId ? { itemId: p.itemId } : {}),
        ...(p.position !== undefined ? { position: p.position } : {}),
        content: p.content,
        ...(p.communication ? { communication: p.communication } : {}),
        ...(p.createdBy !== undefined ? { author: p.createdBy } : {}),
      });
      let candidatePending: PendingUserMessage[];
      if (!hydratePending) {
        candidatePending = state.pendingUserMessages;
      } else {
        const serverPending = (session.pendingInputs ?? []).map(toPending);
        // One-to-one consumption so two identical queued sends still match
        // pairwise. Content (not text) equality so image-only messages
        // correlate too.
        const unmatchedServer = [...serverPending];
        const unknownToServer = state.pendingUserMessages.filter((p) => {
          const i = unmatchedServer.findIndex(
            (candidate) =>
              candidate.tempId === p.tempId ||
              candidate.tempId === p.pendingId ||
              (candidate.itemId !== undefined &&
                [p.itemId, p.stableId].includes(candidate.itemId)) ||
              (!candidate.itemId &&
                !candidate.sentMidTurn &&
                !p.itemId &&
                !p.sentMidTurn &&
                (!p.stableId || p.serverOwnedInitial) &&
                !candidate.communication &&
                !p.communication &&
                pendingContentsMatch(p, candidate.content)),
          );
          if (i === -1) return true;
          unmatchedServer.splice(i, 1);
          return false;
        });
        // pending_inputs is FIFO-ordered and sends are serialized through
        // the send chain, so server-known entries precede in-flight ones.
        candidatePending = [...serverPending, ...unknownToServer];
      }
      const syntheticError: ErrorBlock | null =
        session.status === "failed" && session.lastTaskError != null && !hasErrorBlock
          ? {
              type: "error",
              ctx: { agent: null, depth: 0, turn: 0, timestamp: 0, responseId: "", itemId: null },
              message: session.lastTaskError.message,
              source: "",
              code: session.lastTaskError.code,
              ...structuredErrorFields(session.lastTaskError, session.lastTaskError.agent_name),
            }
          : null;
      return {
        ...effectiveBindingPatch,
        // Even a cold bind can receive a live turn while history is loading.
        ...(sameTurnState(stateBeforeFetch, state)
          ? reconnectStatusPatch(session, state, launchBeforeFetch, stateBeforeFetch.todos)
          : {}),
        ...reconcileExactPendingInputs(
          syntheticError !== null ? [...allBlocks, syntheticError] : allBlocks,
          state,
          reconcilePendingMessages(candidatePending, allBlocks, session),
        ),
        ...(unsentDraft !== null && state.failedSendDraft === null
          ? { failedSendDraft: unsentDraft }
          : {}),
        loadingConversation:
          versionedBootstrap && !state.transcriptCheckpoint && state.blocks.length === 0,
        hasMoreHistory: canonicalReplayWon ? get().hasMoreHistory : page.hasMore,
        oldestItemId: canonicalReplayWon ? get().oldestItemId : oldestItemId,
        historyWindowStartPosition: canonicalReplayWon
          ? get().historyWindowStartPosition
          : earlierHistoryPosition(state.historyWindowStartPosition, items[0]?.position),
        // The window cursor was reset: void any in-flight loadMoreHistory.
        historyGeneration: state.historyGeneration + 1,
        // The voided page's stale early-return skips its own flag clear.
        loadingMoreHistory: false,
        blockedOn: null,
        // This conversation's own effective effort, which is what a warm switch
        // back re-projects (it does not re-bind, so it cannot recompute it).
        sessionReasoningEffort: effectiveEffort,
        tokensUsed: session.lastTotalTokens ?? null,
        sessionCostUsd:
          state.sessionCostUsd !== stateBeforeFetch.sessionCostUsd
            ? state.sessionCostUsd
            : (session.totalCostUsd ?? state.sessionCostUsd),
        sessionUsageByModel:
          state.sessionUsageByModel !== stateBeforeFetch.sessionUsageByModel
            ? state.sessionUsageByModel
            : (session.usageByModel ?? state.sessionUsageByModel),
      };
    });
    if (current() && !canonicalReplayWon && items[0]?.position !== undefined)
      recordTranscriptLoadedRange(id, items[0].position, items[0].id, readerScope);
    if (current() && get().isNativeTerminalSession) void refreshServerQueue(id);
    if (session.usageIncluded === false) void hydrateSessionUsage(id);
    racedNativeModelOptions.delete(id);
  } catch (err) {
    if (!current()) return settleBinding();
    if (!bootstrapCurrent()) {
      set({ loadingConversation: false });
      return;
    }
    set({
      loadingConversation: false,
      conversationLoadError: err instanceof Error ? err : new Error(String(err)),
    });
  }
}

/** Hydrate display-only subtree totals without delaying session reconciliation. */
async function hydrateSessionUsage(
  id: string,
  reportFailure = false,
  force = false,
): Promise<void> {
  const entry = conversationRegistry.peek(id);
  const before = entry?.getState();
  const binding = before?.abortController;
  if (
    !entry ||
    entry.disposed ||
    !before ||
    (!reportFailure && (!binding || binding.signal.aborted))
  )
    return;
  const scope = transcriptReaderScope();
  const authority = sessionMetadataAuthority();
  const fetcher = getTriuneHostConfig().fetcher;
  const sameScope = (read: Pick<SessionUsageRead, "scope" | "authority" | "fetcher">) =>
    read.scope === scope && read.authority === authority && read.fetcher === fetcher;
  const existing = sessionUsageHydrations.get(id);
  if (
    existing &&
    existing.entry === entry &&
    !existing.controller.signal.aborted &&
    sameScope(existing)
  )
    return reportFailure ? existing.promise : existing.promise.catch(() => {});
  existing?.controller.abort();
  const last = sessionUsageHydrationTimes.get(entry);
  if (reportFailure && !force && last && sameScope(last) && Date.now() - last.at < 5000) return;

  const controller = new AbortController();
  const abort = () => controller.abort();
  // Menu reads have their own lifetime, including when the transcript is offline.
  if (!reportFailure) binding?.signal.addEventListener("abort", abort, { once: true });
  const revisionsBeforeFetch = sessionUsageRevisions.get(entry) ?? { cost: 0, models: 0 };
  const current = () =>
    !controller.signal.aborted &&
    !entry.disposed &&
    conversationRegistry.peek(id) === entry &&
    transcriptReaderScope() === scope &&
    sessionMetadataAuthority() === authority &&
    getTriuneHostConfig().fetcher === fetcher &&
    (reportFailure || entry.getState().abortController === binding);
  const promise = Promise.resolve().then(async () => {
    try {
      const usage = await getSessionUsage(id, { signal: controller.signal });
      if (!current()) return;
      if (usage.id !== id)
        throw new Error("Usage response does not match the requested conversation");
      const revisions = sessionUsageRevisions.get(entry) ?? { cost: 0, models: 0 };
      sessionUsageHydrationTimes.set(entry, { at: Date.now(), scope, authority, fetcher });
      // A live cost/model update during the read wins independently for each field.
      entrySetter(entry)((state) => ({
        ...(revisions.cost === revisionsBeforeFetch.cost &&
        state.sessionCostUsd === before.sessionCostUsd
          ? { sessionCostUsd: usage.totalCostUsd ?? state.sessionCostUsd }
          : {}),
        ...(revisions.models === revisionsBeforeFetch.models &&
        state.sessionUsageByModel === before.sessionUsageByModel
          ? { sessionUsageByModel: usage.usageByModel ?? state.sessionUsageByModel }
          : {}),
      }));
    } catch (error) {
      if (current()) throw error;
    } finally {
      binding?.signal.removeEventListener("abort", abort);
      if (sessionUsageHydrations.get(id)?.controller === controller)
        sessionUsageHydrations.delete(id);
    }
  });
  sessionUsageHydrations.set(id, { entry, controller, promise, scope, authority, fetcher });
  return reportFailure ? promise : promise.catch(() => {});
}

/**
 * Resolve after `ms`, or immediately when `signal` aborts (so switchTo /
 * unmount interrupts a pending reconnect backoff instead of stalling the
 * loop's teardown).
 */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
    // Register first, then re-check: an abort that fired before the listener
    // was attached won't dispatch to it, so resolve now if already aborted.
    // (`resolve` is idempotent; this closes any registration-ordering gap.)
    if (signal.aborted) onAbort();
  });
}

/**
 * Halved-to-full jittered exponential backoff between CONSECUTIVE failed
 * opens. Only called with `failedOpens >= 1` — a drop after a healthy
 * connection reconnects instantly (no delay), so the first attempt
 * (`failedOpens === 1`) backs off from the base, doubling per failure up
 * to the cap.
 */
function nextReconnectDelay(failedOpens: number): number {
  const base = Math.min(STREAM_RECONNECT_BASE_MS * 2 ** (failedOpens - 1), STREAM_RECONNECT_MAX_MS);
  return base / 2 + Math.random() * (base / 2);
}

/**
 * Drop the ephemeral (un-persisted) streamed blocks ahead of a reconnect.
 *
 * The server replays an in-flight turn's assistant TEXT on reconnect
 * but NOT its committed items — tool calls / completed messages were
 * persisted mid-turn and keep their `itemId`s. Two replay shapes, two
 * drops:
 *
 * - Response-scoped (in-process agents): the replay is a fresh
 *   `response.created` + the joined streamed-so-far text under the same
 *   `responseId`, so the in-flight response's `itemId`-less blocks (its
 *   `response_start` marker and streamed text/reasoning chunks) are
 *   dropped; the replay rebuilds them exactly once. Gated on a
 *   streaming `activeResponse` — without one there is no rid to scope
 *   the drop.
 * - Native live previews (`live:<message_id>` provisional blocks): the
 *   same server replays one cumulative delta, so discard that server's
 *   streamed suffix before appending the replay. After a server restart,
 *   retain the prior server's prefix, which the new process cannot replay.
 *   Committed items remove their previews during snapshot reconciliation.
 *
 * Committed blocks are kept in place so they aren't lost (the replay
 * won't resend them) and dedupe by `itemId` against the live tail.
 * Elicitation and error blocks are itemId-less but NOT part of the
 * text replay (they are never items, and the SSE stream has no
 * elicitation replay), so they're kept too — dropping a pending
 * ApprovalCard here would orphan the parked prompt until a full page
 * refresh.
 */
function markLivePreviewsInterrupted(id: string, set: Setter): void {
  set((state) => {
    if (
      state.conversationId !== id ||
      state.sessionStatus === "failed" ||
      state.activeResponse?.state === "failed" ||
      state.activeResponse?.state === "cancelled" ||
      !state.blocks.some(isLiveProvisionalBlock)
    ) {
      return {};
    }
    const blocks = state.blocks.map((block) =>
      isLiveProvisionalBlock(block) && block.type === "text_done" && !block.previewInterrupted
        ? { ...block, previewInterrupted: true }
        : block,
    );
    return blocks.some((block, index) => block !== state.blocks[index]) ? { blocks } : {};
  });
}

function dropEphemeralInFlightBlocks(id: string, set: Setter): void {
  set((s) => {
    if (s.conversationId !== id) return {};
    const active = s.activeResponse;
    const rid =
      active !== null && active.state === "streaming" && active.responseId
        ? active.responseId
        : null;
    const kept: AnyBlock[] = [];
    for (const block of s.blocks) {
      if (isLiveProvisionalBlock(block)) {
        kept.push(block);
      } else if (
        block.type === "elicitation" ||
        block.type === "error" ||
        rid === null ||
        block.ctx.responseId !== rid ||
        Boolean(block.ctx.itemId)
      ) {
        kept.push(block);
      }
    }
    if (kept.length === s.blocks.length && kept.every((block, i) => block === s.blocks[i])) {
      return {};
    }
    return { blocks: kept };
  });
}

/**
 * How many pages `reconcileOnReconnect` will walk backwards looking for
 * overlap with the already-rendered transcript before giving up and
 * re-hydrating the window wholesale. Bounds the per-reconnect fan-out for
 * a very long disconnect gap (the fallback is one initial-window fetch).
 */
const RECONNECT_BACKFILL_MAX_PAGES = 4;
const HISTORY_REPAIR_PAGE_SIZE = 100;

/**
 * Launch stages are not replayed, so a launch last seen in flight takes a snapshot's
 * stage; one that settled unseen starts the runner grace a live `ready` would.
 */
function launchSnapshotPatch(
  session: Session,
  state: Pick<ConversationState, "sandboxStatus" | "sandboxActionDismissed">,
): Partial<
  Pick<ConversationState, "sandboxStatus" | "sandboxActionDismissed" | "runnerLaunchedAt">
> {
  if (state.sandboxStatus === null || state.sandboxStatus.stage === "failed") return {};
  const sandboxStatus = session.sandboxStatus ?? null;
  // A snapshot that shows the launch moved on ends the dismissal of its last warning.
  const sandboxActionDismissed =
    sandboxStatus?.stage === "action_required" ? state.sandboxActionDismissed : null;
  return sandboxStatus === null
    ? { sandboxStatus, sandboxActionDismissed, runnerLaunchedAt: Date.now() }
    : { sandboxStatus, sandboxActionDismissed };
}

export function isCodexTurn(id: string | null | undefined): boolean {
  return Boolean(id?.startsWith("codex_") && id !== "codex_" && id !== "codex_native");
}

// A steer creates a delivery response inside the native turn. Its wrapper
// must not take over Stop or settle the turn when delivery completes.
function isSteerWrapper(state: ChatState, id: string | null | undefined): boolean {
  return Boolean(
    id?.startsWith("resp_") &&
    state.activeResponse?.state === "streaming" &&
    isCodexTurn(state.activeResponse.responseId),
  );
}

/**
 * Session-snapshot state every reconnect path recovers: `sessionStatus`,
 * token/context/cost counters, the MCP startup band, and — when the turn
 * ended during the gap —
 * the terminal `activeResponse` transition the missed `session.status`
 * event would have applied, so "Working…" clears.
 *
 * The inverse also matters: when the snapshot shows a turn STILL running and
 * carries its in-flight `activeResponseId`, reopen the streaming
 * `activeResponse`. The SSE stream is snapshot + live tail with no replay, so
 * the turn-start `running` edge that originally opened it is never re-sent —
 * without this, a client connecting mid-turn (reconnect, or first open of an
 * already-running native session) would leave the turn's bubble non-streaming
 * and its tool cards static for the rest of the turn.
 */
function reconnectStatusPatch(
  session: Session,
  s: ChatState,
  launchBeforeFetch: ConversationState["mcpStartupLaunch"] | undefined,
  todosBeforeFetch: ConversationState["todos"],
): Partial<ChatState> {
  const steerWrapper = isSteerWrapper(s, session.activeResponseId);
  if (s.conversationId !== null) {
    if (session.status === "running" && session.activeResponseId && !steerWrapper) {
      selectedQueueTurn(s.conversationId, session.activeResponseId);
    } else if (
      session.status === "idle" ||
      session.status === "waiting" ||
      session.status === "failed"
    ) {
      // A fresh snapshot can settle a selected turn whose terminal edge was missed.
      for (const [stableId, send] of selectedQueueSends.get(s.conversationId) ?? []) {
        if (send.responseId !== null) releaseSelectedQueueSend(s.conversationId, stableId);
      }
    }
  }
  const hasStartupInputReceipts = s.hasStartupInputReceipts || sessionHasRetainedInputs(session);
  if (hasStartupInputReceipts && s.conversationId) {
    refreshStartupInputReceipts(s.conversationId);
  }
  const patch: Partial<ChatState> = {
    sessionStatus: session.status,
    turnRetry:
      session.status === "running" &&
      session.activeResponseId &&
      session.turnRetry &&
      !s.interruptedResponseIds.includes(session.activeResponseId) &&
      !(
        s.activeResponse?.responseId === session.activeResponseId &&
        s.activeResponse.state === "cancelled"
      )
        ? { responseId: session.activeResponseId, reason: session.turnRetry }
        : null,
    startupPending: sessionStartupPending(session),
    hasStartupInputReceipts,
    ...sessionWorkspacePatch(s, session),
    ...mcpStartupSnapshotPatch(session, s, launchBeforeFetch),
    ...launchSnapshotPatch(session, s),
    // A `session.model` missed in the gap would otherwise hold a first
    // message on `waitForInitialDispatch` until its deadline.
    ...snapshotModelPatch(session, s),
  };
  // Recover the background-shell tally across the gap too, so the spinner
  // returns to "N background tasks still running" rather than vanishing on reconnect.
  patch.backgroundTaskCount = session.backgroundTaskCount ?? 0;
  patch.backgroundTasks = session.backgroundTasks ?? [];
  // A live replacement, including an empty plan, wins over an older snapshot.
  if (s.todos === todosBeforeFetch) patch.todos = session.todos ?? [];
  if (session.contextWindow != null) patch.contextWindow = session.contextWindow;
  if (session.lastTotalTokens != null) patch.tokensUsed = session.lastTotalTokens;
  if (session.totalCostUsd != null) patch.sessionCostUsd = session.totalCostUsd;
  if (session.usageByModel != null) patch.sessionUsageByModel = session.usageByModel;
  // `waiting` is a TURN-END snapshot (the turn finished; only background work
  // outlives it), so it settles the local send lifecycle like `idle` — it must
  // NOT reopen a streaming response. The server keeps `active_response_id`
  // populated across `waiting` (it only pops on idle/failed), so grouping
  // `waiting` with `running` below would re-open "streaming" on a reload/
  // reconnect and strand the composer on the "(queued)" placeholder — re-queuing
  // sends, the exact behavior this fix removes. `sessionStatus` stays `waiting`
  // and `backgroundTaskCount` is recovered above, so the spinner survives.
  if (
    (session.status === "idle" || session.status === "failed") &&
    s.activeResponse?.state === "streaming"
  ) {
    patch.activeResponse = {
      ...s.activeResponse,
      state: session.status === "failed" ? "failed" : "completed",
      error: null,
      completedAt: Date.now(),
    };
    patch.status = "idle";
  } else if (session.status === "waiting") {
    // Turn ended, background work remains. Finalize a still-streaming response
    // and free the local send lifecycle so the composer dispatches a new turn.
    if (s.activeResponse?.state === "streaming") {
      patch.activeResponse = {
        ...s.activeResponse,
        state: "completed",
        error: null,
        completedAt: Date.now(),
      };
    }
    patch.status = "idle";
  } else if (
    session.status === "running" &&
    session.activeResponseId != null &&
    !steerWrapper &&
    (s.activeResponse?.responseId !== session.activeResponseId || isStaleCompletedResponse(s))
  ) {
    // Mid-turn (re)connect: reopen the streaming lifecycle from the snapshot.
    // A stale completion of this same id must not suppress a continuing turn;
    // leave a locally cancelled response with the same id untouched.
    patch.activeResponse = {
      responseId: session.activeResponseId,
      state: "streaming",
      error: null,
    };
    patch.status = "streaming";
  }
  if (
    (session.status === "idle" || session.status === "failed") &&
    !sessionStartupPending(session) &&
    s.status === "streaming" &&
    !holdsInitialDraft(s) &&
    !s.pendingUserMessages.some(
      (message) => message.stableId && inFlightSends.has(message.stableId),
    )
  ) {
    patch.status = "idle";
    patch.sendLatchedAt = null;
  }
  return patch;
}

/**
 * Re-read only a launch's stage, on screen or not. Live events that leave the launch
 * alone can't void the read; a launch update that lands during it wins instead.
 */
async function reconcileLaunchStatus(id: string, set: Setter, get: Getter): Promise<void> {
  const before = get().sandboxStatus;
  let session: Session;
  try {
    session = await getSessionSlim(id);
  } catch {
    return;
  }
  if (isConversationDisposed(id)) return;
  set((s) => (s.sandboxStatus === before ? launchSnapshotPatch(session, s) : {}));
}

export function queueBlockedBySnapshot(state: ConversationState, snapshot?: Session): boolean {
  return (
    state.sessionStatus === "idle" &&
    snapshot?.status === "running" &&
    (!state.activeResponse ||
      (!!snapshot.activeResponseId &&
        snapshot.activeResponseId !== state.activeResponse.responseId))
  );
}

function hasRetainedBusyTurn(state: ConversationState): boolean {
  return (
    state.sessionStatus === "running" ||
    state.activeResponse?.state === "streaming" ||
    (state.status === "streaming" && state.sendLatchedAt === null)
  );
}

function sameTurnState(before: ChatState, current: ChatState): boolean {
  return (
    before.sessionStatus === current.sessionStatus &&
    before.turnRetry === current.turnRetry &&
    before.status === current.status &&
    before.activeResponse?.responseId === current.activeResponse?.responseId &&
    before.activeResponse?.state === current.activeResponse?.state &&
    before.activeResponse?.completedAt === current.activeResponse?.completedAt &&
    before.sendLatchedAt === current.sendLatchedAt
  );
}

const statusReadsInFlight = new WeakSet<AbortController>();

// A committed answer can precede more work. Give the usual idle edge time to
// arrive, then ask for status twice at most, even if several hints coincide.
const turnStatusChecks = new WeakMap<AbortController, { responseId?: string }>();

function scheduleTurnStatusCheck(id: string): void {
  const entry = conversationRegistry.peek(id);
  if (!entry || !conversationRegistry.isVisible(id)) return;
  const { abortController: controller, activeResponse } = entry.getState();
  if (!controller || controller.signal.aborted) return;
  const responseId = activeResponse?.responseId;
  const pending = turnStatusChecks.get(controller);
  if (pending && pending.responseId === responseId) return;
  const job = { responseId };
  turnStatusChecks.set(controller, job);
  const check = () => {
    const state = entry.getState();
    if (
      turnStatusChecks.get(controller) !== job ||
      state.abortController !== controller ||
      state.activeResponse?.responseId !== responseId
    )
      return;
    if (
      !hasRetainedBusyTurn(state) &&
      (!useChatStore.getState().queuedMessages.some((m) => m.conversationId === id) ||
        !queueBlockedBySnapshot(state, queryClient?.getQueryData<Session>(["session", id])))
    )
      return;
    void reconcileActiveSessionStatus(id, controller, entrySetter(entry), entryGetter(entry));
  };
  void abortableDelay(300, controller.signal).then(check);
  void abortableDelay(RECONNECT_STATUS_CATCHUP_DELAYS_MS[0], controller.signal).then(() => {
    check();
    if (turnStatusChecks.get(controller) === job) turnStatusChecks.delete(controller);
  });
}

/**
 * Reconcile the visible conversation's lifecycle from its persisted snapshot.
 *
 * A stream pump can keep receiving heartbeats while missing a lifecycle event.
 * Periodically re-read durable status, discarding a snapshot if any semantic
 * stream event arrives during the fetch.
 */
async function reconcileActiveSessionStatus(
  id: string,
  controller: AbortController,
  set: Setter,
  get: Getter,
  retryAfterConcurrentUpdate = false,
): Promise<void> {
  if (
    queryClient === null ||
    controller.signal.aborted ||
    !conversationRegistry.isVisible(id) ||
    get().abortController !== controller ||
    statusReadsInFlight.has(controller)
  ) {
    return;
  }
  statusReadsInFlight.add(controller);
  const stateBeforeFetch = get();
  const authority = sessionMetadataAuthority();
  const revisionBeforeFetch = streamEventRevisions.get(id) ?? 0;
  const cachedSession = queryClient.getQueryData<Session>(["session", id]);
  const snapshotController = new AbortController();
  const abortSnapshot = () => snapshotController.abort();
  controller.signal.addEventListener("abort", abortSnapshot, { once: true });
  const snapshotTimeout = window.setTimeout(
    abortSnapshot,
    ACTIVE_SESSION_STATUS_RECONCILE_TIMEOUT_MS,
  );
  let session: Session;
  try {
    // This read must not join the shared React Query request: an older request
    // could have started before the live event this reconciliation follows.
    session = await getSessionSlim(id, { signal: snapshotController.signal });
  } catch {
    return;
  } finally {
    statusReadsInFlight.delete(controller);
    window.clearTimeout(snapshotTimeout);
    controller.signal.removeEventListener("abort", abortSnapshot);
  }
  const current = get();
  if (
    controller.signal.aborted ||
    session.id !== id ||
    sessionMetadataAuthority() !== authority ||
    isConversationDisposed(id) ||
    !conversationRegistry.isVisible(id) ||
    get().abortController !== controller ||
    !sameTurnState(stateBeforeFetch, current)
  ) {
    return;
  }
  if (
    (streamEventRevisions.get(id) ?? 0) !== revisionBeforeFetch ||
    current.backgroundTaskCount !== stateBeforeFetch.backgroundTaskCount ||
    current.backgroundTasks !== stateBeforeFetch.backgroundTasks ||
    current.mcpStartup !== stateBeforeFetch.mcpStartup ||
    current.contextWindow !== stateBeforeFetch.contextWindow ||
    current.tokensUsed !== stateBeforeFetch.tokensUsed ||
    current.sessionCostUsd !== stateBeforeFetch.sessionCostUsd ||
    current.sessionUsageByModel !== stateBeforeFetch.sessionUsageByModel
  ) {
    // Opening can overlap transcript replay. Retry once if it left the
    // turn intact but made this read too old for the rest of the metadata.
    if (retryAfterConcurrentUpdate) await reconcileActiveSessionStatus(id, controller, set, get);
    return;
  }
  const turnEnded =
    session.status === "idle" || session.status === "waiting" || session.status === "failed";
  // A launch or incomplete snapshot cannot release a busy conversation.
  if (
    (current.sessionStatus === "running" || queueBlockedBySnapshot(current, cachedSession)) &&
    session.status !== "running" &&
    !turnEnded
  )
    return;
  // An unscoped running event can leave the cold queue gate holding an old
  // running snapshot even after the store settles. Preserve newer cache writes.
  if (
    (!current.activeResponse || queueBlockedBySnapshot(current, cachedSession)) &&
    cachedSession?.status === "running" &&
    turnEnded &&
    queryClient.getQueryData(["session", id]) === cachedSession
  ) {
    queryClient.setQueryData(["session", id], {
      ...cachedSession,
      status: session.status,
      activeResponseId: session.activeResponseId,
    });
  }
  const pending = pendingElicitationBlocksFromSnapshot(session);
  const before = captureElicitationIdsByStatus(stateBeforeFetch.blocks);
  set((s) => {
    const patch = reconnectStatusPatch(
      session,
      s,
      stateBeforeFetch.mcpStartupLaunch,
      stateBeforeFetch.todos,
    );
    const cards = reconcileElicitationBlocks(
      s.blocks,
      pending,
      before.pending,
      before.autoResolved,
      before.cards,
    );
    const blocks =
      snapshotCompactionSpinners(cards ?? s.blocks, s.activeResponse, patch.activeResponse) ??
      cards;
    return blocks === null ? patch : { ...patch, blocks };
  });
  if (get().sessionStatus !== current.sessionStatus)
    patchConversationStatusInCache(id, get().sessionStatus);
  if (session.usageIncluded === false) void hydrateSessionUsage(id);
  const ignored = nativePreviewTombstonesByController.get(controller);
  const settled = get().activeResponse;
  if (ignored && current.activeResponse?.state === "streaming" && settled?.state === "completed")
    scheduleCompletionRecovery(id, settled.responseId, set, get, ignored);
  if (
    ignored &&
    get().blocks.some(
      (block) =>
        isLiveProvisionalBlock(block) && block.type === "text_done" && block.previewInterrupted,
    )
  ) {
    // Retry a missed final-item backfill on the existing status-reconcile cadence.
    void reconcileOnReconnect(id, set, get, ignored);
  }
}

/**
 * Reconcile rendered ApprovalCards against a reconnect snapshot's
 * pending-elicitation list.
 *
 * Elicitations are keyed by `elicitationId`, never `itemId` (they are
 * not persisted items), so the reconnect item backfill can't recover
 * them — and the SSE stream has no elicitation replay, so a prompt
 * whose `response.elicitation_request` fired into the dead socket
 * would otherwise stay invisible until a page refresh. The snapshot's
 * `pending_elicitations` (served from the server's in-memory index) is
 * the source of truth for what is still parked. Three reconciliations:
 *
 * - A prompt in the snapshot with no rendered card → append a fresh
 *   pending card (it fired during the gap).
 * - Absence retires a pending card. Codex can lose its waiter on
 *   restart, so this alone gives us no evidence of a decision.
 * - A rendered auto-resolved card present in the snapshot → flip back
 *   to pending in place (the prompt re-parked after its deferred clear
 *   fired), so the user can still answer it.
 *
 * The two flips are restricted to cards captured in the `preGap*` sets
 * — cards the caller saw BEFORE fetching the snapshot. Cards the live
 * pump adds or resolves while the fetch is in flight are newer than
 * the snapshot and must not be rewound by its stale view.
 *
 * Returns the patched block list, or `null` when nothing changed.
 */
function reconcileElicitationBlocks(
  blocks: AnyBlock[],
  snapshotPending: AnyBlock[] | undefined,
  preGapPendingIds: Set<string>,
  preGapAutoResolvedIds: Set<string>,
  preGapCards: Map<string, ElicitationBlock>,
): AnyBlock[] | null {
  if (!snapshotPending) return null;
  let changed = false;
  const renderedIds = new Set<string>();
  const patched = blocks.map((b) => {
    if (b.type !== "elicitation") return b;
    renderedIds.add(b.elicitationId);
    const currentDelivery = snapshotPending.find(
      (candidate): candidate is ElicitationBlock =>
        candidate.type === "elicitation" && candidate.elicitationId === b.elicitationId,
    );
    if (currentDelivery?.runnerDelivery && preGapCards.get(b.elicitationId) === b) {
      if (
        b.runnerDelivery?.attempt_id === currentDelivery.runnerDelivery.attempt_id &&
        b.status === "responded"
      )
        return b;
      changed = true;
      return { ...currentDelivery, ctx: b.ctx };
    }
    // Snapshot absence is not an exact receipt for an unknown runner attempt.
    if (b.runnerDelivery) return b;
    const codex = isCodexElicitation(b);
    if ((codex || b.nativeDelivery) && preGapCards.get(b.elicitationId) !== b) return b;
    if (
      currentDelivery?.nativeDelivery &&
      !b.nativeDeliveryResolved &&
      (b.status === "pending" || b.response?.action === "auto_resolved")
    ) {
      changed = true;
      return { ...currentDelivery, ctx: b.ctx };
    }
    if (b.status === "pending" && preGapPendingIds.has(b.elicitationId) && !currentDelivery) {
      changed = true;
      const updated: ElicitationBlock = {
        ...b,
        status: "responded",
        response: codex
          ? { action: "auto_resolved", reason: "unavailable" }
          : { action: "auto_resolved" },
      };
      return updated;
    }
    if (
      b.status === "responded" &&
      b.response?.action === "auto_resolved" &&
      !b.nativeDelivery &&
      preGapAutoResolvedIds.has(b.elicitationId) &&
      currentDelivery
    ) {
      changed = true;
      if (b.response.reason === "unavailable") return { ...currentDelivery, ctx: b.ctx };
      const updated: ElicitationBlock = { ...b, status: "pending", response: null };
      return updated;
    }
    return b;
  });
  // Gap-fired prompts land at the bottom of the chat — the same
  // position the live stream would have given them.
  const missing = snapshotPending.filter(
    (b) => b.type === "elicitation" && !renderedIds.has(b.elicitationId),
  );
  if (missing.length === 0 && !changed) return null;
  return [...patched, ...missing];
}

/**
 * Drop live question / plan cards that history has already rebuilt.
 *
 * An answered card stays in the block list, and history hydration
 * reconstructs the same card from the persisted tool call once its
 * result lands — so a merge that pulls fresh items in alongside the
 * live tail would show the exchange twice. The two copies carry
 * different elicitation ids (the live one is minted per prompt and
 * never persisted), so they pair on what was asked instead. Only
 * answered cards are dropped: a still-parked prompt is the one the
 * user can act on, and no persisted item can rebuild it.
 *
 * @param liveBlocks - Blocks the live pump produced.
 * @param historyBlocks - Blocks translated from persisted items.
 * @returns `liveBlocks` without the copies history now carries.
 */
function withoutRebuiltUserInputCards(
  liveBlocks: AnyBlock[],
  historyBlocks: AnyBlock[],
): AnyBlock[] {
  const rebuilt = new Set<string>();
  for (const b of historyBlocks) {
    // Canonical receipts are paired by session and request ID after the merge.
    if (b.type !== "elicitation" || b.phase === "question_receipt") continue;
    const key = userInputElicitationKey(b);
    if (key !== null) rebuilt.add(key);
  }
  if (rebuilt.size === 0) return liveBlocks;
  return liveBlocks.filter((b) => {
    if (
      b.type !== "elicitation" ||
      b.status !== "responded" ||
      b.response?.reason === "unavailable" ||
      b.phase === "question_receipt"
    )
      return true;
    const key = userInputElicitationKey(b);
    return key === null || !rebuilt.has(key);
  });
}

/**
 * Snapshot the ids of currently rendered elicitation cards, split by
 * answerable state, BEFORE a snapshot fetch. `pending` cards are
 * eligible for the gap-resolved flip; `autoResolved` cards are
 * eligible for the re-parked revival. See
 * `reconcileElicitationBlocks` for why eligibility is captured ahead
 * of the fetch.
 */
function captureElicitationIdsByStatus(blocks: AnyBlock[]): {
  pending: Set<string>;
  autoResolved: Set<string>;
  cards: Map<string, ElicitationBlock>;
} {
  const cards = new Map<string, ElicitationBlock>();
  const pending = new Set<string>();
  const autoResolved = new Set<string>();
  for (const b of blocks) {
    if (b.type !== "elicitation") continue;
    cards.set(b.elicitationId, b);
    if (b.status === "pending") pending.add(b.elicitationId);
    else if (b.response?.action === "auto_resolved") autoResolved.add(b.elicitationId);
  }
  return { pending, autoResolved, cards };
}

/** Merge preserved itemless history back into a freshly loaded item window. */
function mergeReconnectWindow(windowBlocks: AnyBlock[], tail: AnyBlock[]): AnyBlock[] {
  return orderTranscriptBlocks([...windowBlocks, ...tail]);
}

/**
 * Reconnect fallback when the disconnect gap outran the incremental
 * backfill cap: replace the history window wholesale from one fresh window
 * fetch, exactly as a cold bind does — same size, same single round trip.
 * The reader did not ask for this either (it fires off a dropped stream), so
 * paging it in over several requests would shift the transcript under them
 * for the same reason opening a session used to. Pre-gap blocks are
 * dropped (the fresh window re-covers the newest items; older turns stay
 * reachable via scroll-up, since `oldestItemId` / `hasMoreHistory` are
 * reset alongside) while the live tail the reconnected pump has already
 * delivered — newly committed items plus the active turn's replayed
 * in-flight ephemera — is kept after the window. Itemless elicitation/error
 * blocks cannot be recreated by the fetch, but they may be older than the
 * fresh items, so wall-clock-stamped ones are merged back chronologically
 * instead of blindly appended. Elicitation cards are then reconciled against
 * the snapshot's pending list (see `reconcileElicitationBlocks`).
 */
async function rehydrateWindowOnReconnect(
  id: string,
  session: Session,
  preGapIds: Set<string>,
  preGapElicitations: ReturnType<typeof captureElicitationIdsByStatus>,
  set: Setter,
  get: Getter,
  ignoredNativeMessageIds: Set<string>,
  readStatusPatch: (session: Session, state: ChatState) => Partial<ChatState>,
  signal: AbortSignal,
): Promise<void> {
  // Pinned at entry (still the caller's generation — its guards just passed).
  const generation = get().historyGeneration;
  const controller = get().abortController;
  const readerScope = transcriptReaderScope();
  const entry = conversationRegistry.peek(id);
  const loadedMinimum = earlierHistoryPosition(
    get().historyWindowStartPosition,
    get().historyWindowRestorePosition,
  );
  const stale = () =>
    signal.aborted ||
    isConversationDisposed(id) ||
    controller?.signal.aborted === true ||
    get().abortController !== controller ||
    conversationRegistry.peek(id) !== entry ||
    transcriptReaderScope() !== readerScope ||
    get().historyGeneration !== generation;
  let fresh: SessionItemsPage;
  try {
    fresh = await fetchSessionItemsPage(id, { limit: HISTORY_REPAIR_PAGE_SIZE, signal });
    if (stale()) return;
    // Legacy recovery must refresh the reader's expanded extent, not shrink it.
    /* oxlint-disable no-await-in-loop */
    while (fresh.hasMore) {
      if (loadedMinimum === null || (fresh.items[0]?.position ?? -1) <= loadedMinimum) break;
      if (stale()) return;
      const before = fresh.items[0]!.id;
      const older = await fetchSessionItemsPage(id, {
        olderThan: before,
        limit: SESSION_HISTORY_PAGE_SIZE,
        signal,
      });
      if (stale()) return;
      if (!older.items.length || older.items[0]!.id === before) return;
      fresh = { ...fresh, items: [...older.items, ...fresh.items], hasMore: older.hasMore };
    }
    /* oxlint-enable no-await-in-loop */
  } catch (error) {
    if (stale()) return;
    throw error;
  }
  if (stale()) return;
  if (controller) conversationSynchronization(controller).cursor = undefined;
  const snapshotNativeMessageIds = nativeCompletedMessageIds(fresh.items);
  snapshotNativeMessageIds.forEach((messageId) => ignoredNativeMessageIds.add(messageId));
  const freshBlocks = snapshotTranscriptBlocks(id, fresh.items, session);
  void reconcileHeldQueue(id, freshBlocks, session);
  const snapshotPending = pendingElicitationBlocksFromSnapshot(session);
  const freshItemIds = new Set([...fresh.items.map((it) => it.id), ...waitingInputIds(session)]);
  const gapUserTexts = committedUserTextsOf(
    freshBlocks.filter((b) => b.ctx.itemId && !preGapIds.has(b.ctx.itemId)),
  );
  set((s) => {
    const rid = s.activeResponse?.state === "streaming" ? s.activeResponse.responseId : null;
    const currentBlocks = withoutDeliveredSendFailureCards(
      withoutNativePreviews(s.blocks, snapshotNativeMessageIds),
      freshItemIds,
      gapUserTexts,
      session,
    );
    const tail = currentBlocks.filter((b) => {
      if (b.ctx.itemId) return !preGapIds.has(b.ctx.itemId);
      // Elicitation/error blocks aren't items, so the fresh fetch can't recreate them.
      if (b.type === "elicitation" || b.type === "error") return true;
      return rid !== null && b.ctx.responseId === rid;
    });
    const tailIds = new Set(
      tail.map((b) => b.ctx.itemId).filter((iid): iid is string => Boolean(iid)),
    );
    const windowBlocks = freshBlocks.filter((b) => !b.ctx.itemId || !tailIds.has(b.ctx.itemId));
    const merged = mergeReconnectWindow(
      windowBlocks,
      withoutRebuiltUserInputCards(tail, windowBlocks),
    );
    const statusPatch = readStatusPatch(session, s);
    const blocks =
      reconcileElicitationBlocks(
        merged,
        snapshotPending,
        preGapElicitations.pending,
        preGapElicitations.autoResolved,
        preGapElicitations.cards,
      ) ?? merged;
    return {
      ...statusPatch,
      // Same persisted-item evidence as the reconnect path: a rehydrated item
      // can be a send whose POST died in the gap.
      ...reconcileSendDraftWithSnapshot(s, freshItemIds, session),
      ...reconcileExactPendingInputs(
        withWaitingInputs(
          snapshotCompactionSpinners(blocks, s.activeResponse, statusPatch.activeResponse) ??
            blocks,
          session,
          preGapIds,
        ),
        s,
        reconcilePendingMessages(
          s.pendingUserMessages,
          freshBlocks.filter((block) => block.ctx.itemId && !preGapIds.has(block.ctx.itemId)),
          session,
        ),
      ),
      historyWindowStartPosition: earlierHistoryPosition(loadedMinimum, fresh.items[0]?.position),
      historyWindowRestorePosition: null,
      transcriptCheckpoint: null,
      hasMoreHistory: fresh.hasMore,
      oldestItemId: fresh.items[0]?.id ?? null,
      loadingMoreHistory: false,
      // The window cursor was reset: void any in-flight loadMoreHistory.
      historyGeneration: s.historyGeneration + 1,
    };
  });
  if (
    fresh.items[0]?.position !== undefined &&
    transcriptReaderScope() === readerScope &&
    conversationRegistry.peek(id) === entry &&
    !controller?.signal.aborted
  )
    recordTranscriptLoadedRange(id, fresh.items[0].position, fresh.items[0].id, readerScope);
}

/**
 * Reconcile committed state after a reconnect.
 *
 * Re-fetches the session snapshot + the most-recent items pages and splices
 * in any committed items the live tail can't resupply — items that
 * committed during the disconnect gap, whose stream events fired into a
 * dead socket. Pages backwards (newest-first) until a fetched page overlaps
 * an already-rendered item — or the conversation start — so a gap longer
 * than one page can't leave an unreachable hole between the window and the
 * live tail. Long gaps use larger pages while retaining the reader's window.
 * A deleted pagination cursor falls back to a fresh window.
 * Dedupes by `itemId` and runs concurrently
 * with the live pump — the same race-safe "stream-then-snapshot" shape
 * `bindStream` uses, so a turn that completes between the fetch and the
 * reopen is still caught by one or the other.
 *
 * Also recovers the working-indicator state (`sessionStatus` /
 * `activeResponse`) from the snapshot so a gap-completed turn doesn't leave
 * the spinner stuck, and reconciles ApprovalCards against the snapshot's
 * `pending_elicitations` (see `reconcileElicitationBlocks`) — elicitations
 * are not items, so the item backfill can't recover prompts that fired or
 * resolved while the socket was dead. The backfill path leaves history-window
 * state (`hasMoreHistory` / `oldestItemId`) untouched — a reconnect is not a
 * re-hydrate. Swallows fetch errors: a transient
 * failure just means the next reconnect retries. All writes are
 * `historyGeneration`-guarded so a window reset mid-fetch voids them.
 */
function pendingContentsMatch(
  message: PendingUserMessage,
  content: MessageContentBlock[],
): boolean {
  if (!message.serverOwnedInitial) return contentKeyOf(message.content) === contentKeyOf(content);
  const uploaded = (blocks: MessageContentBlock[]) =>
    blocks.map((block) =>
      block.type === "input_image" || block.type === "input_file"
        ? { type: block.type, filename: block.filename }
        : block,
    );
  return contentKeyOf(uploaded(message.content)) === contentKeyOf(uploaded(content));
}

/** Match receipts individually; terminal input must not consume an unrelated web draft. */
function reconcilePendingMessages(
  pending: PendingUserMessage[],
  committed: AnyBlock[],
  session: Session,
): PendingUserMessage[] {
  // Merge the local and server copies before consuming receipts, so one
  // committed item cannot settle two distinct pending inputs.
  const candidates = [...pending];
  const unmatched = [...pending];
  for (const input of session.pendingInputs ?? []) {
    const exact = unmatched.findIndex(
      (message) =>
        message.pendingId === input.pendingId ||
        message.tempId === input.pendingId ||
        message.stableId === input.pendingId ||
        (input.itemId !== undefined && [message.itemId, message.stableId].includes(input.itemId)),
    );
    const matching =
      exact !== -1
        ? exact
        : unmatched.findIndex(
            (message) =>
              !message.itemId &&
              !message.sentMidTurn &&
              !input.sentMidTurn &&
              (!message.stableId || message.serverOwnedInitial) &&
              !input.itemId &&
              !message.communication &&
              !input.communication &&
              pendingContentsMatch(message, input.content),
          );
    const delivery = {
      ...(input.sentMidTurn ? { sentMidTurn: true } : {}),
      ...(input.inConversation ? { inConversation: true } : {}),
    };
    if (matching !== -1) {
      const [message] = unmatched.splice(matching, 1);
      const at = candidates.indexOf(message!);
      candidates[at] = {
        ...message!,
        pendingId: input.pendingId,
        ...delivery,
        ...(input.itemId ? { itemId: input.itemId } : {}),
        ...(input.position !== undefined ? { position: input.position } : {}),
        content: input.content,
        ...(input.communication ? { communication: input.communication } : {}),
        ...(input.createdBy !== undefined ? { author: input.createdBy } : {}),
      };
    } else {
      candidates.push({
        tempId: input.pendingId,
        ...delivery,
        pendingId: input.pendingId,
        ...(input.itemId ? { itemId: input.itemId } : {}),
        ...(input.position !== undefined ? { position: input.position } : {}),
        posted: true,
        content: input.content,
        ...(input.communication ? { communication: input.communication } : {}),
        ...(input.createdBy !== undefined ? { author: input.createdBy } : {}),
      });
    }
  }
  if (!candidates.length) return candidates;
  const pendingById = indexPendingInputs(candidates);
  const receipts = committed
    .filter((block): block is UserMessageBlock => block.type === "user_message")
    .map((receipt) => ({ receipt, ids: receiptInputIds(receipt) }));
  return candidates.filter((message) => {
    if (message.initialDraft) return true;
    const messageIds = pendingInputIds(message);
    const match = receipts.findIndex(({ receipt, ids }) => {
      if (ids.some((id) => messageIds.includes(id))) return true;
      // Equal text or peer metadata must not steal another input's receipt.
      if (ids.some((id) => pendingById.has(id))) return false;
      if (message.communication || receipt.communication) {
        return (
          message.communication !== undefined &&
          receipt.communication?.message_id === message.communication.message_id &&
          receipt.communication.source_conversation_id ===
            message.communication.source_conversation_id &&
          receipt.communication.destination_conversation_id ===
            message.communication.destination_conversation_id
        );
      }
      if (
        message.sentMidTurn ||
        message.itemId ||
        message.stableId ||
        receipt.inputStableId ||
        receipt.settledInputId
      )
        return false;
      if (messageInputKind(receipt.communication, receipt.userAuthored, receipt.isMeta) !== "human")
        return false;
      if (message.author && receipt.ctx.createdBy && message.author !== receipt.ctx.createdBy)
        return false;
      const text = withoutAttachedMarkers(messageContentText(message.content));
      return text !== ""
        ? withoutAttachedMarkers(messageContentText(receipt.content)).endsWith(text)
        : pendingContentsMatch(message, receipt.content);
    });
    if (match === -1) return true;
    receipts.splice(match, 1);
    return false;
  });
}

const completionRecoveries = new WeakMap<AbortController, { responseId: string }>();

/** A completion may precede persistence or lose its item event while heartbeats stay healthy. */
function scheduleCompletionRecovery(
  id: string,
  responseId: string,
  set: Setter,
  get: Getter,
  ignored: Set<string>,
): void {
  if (sessionUpdatesSocket.supportsTranscripts()) return;
  const controller = get().abortController;
  if (!controller || completionRecoveries.get(controller)?.responseId === responseId) return;
  const job = { responseId };
  completionRecoveries.set(controller, job);
  const generation = get().historyGeneration;
  const current = () =>
    !controller.signal.aborted &&
    get().abortController === controller &&
    get().historyGeneration === generation &&
    get().activeResponse?.responseId === responseId &&
    get().activeResponse?.state === "completed" &&
    completionRecoveries.get(controller) === job;
  void (async () => {
    // Fixed finite attempts also cover completion without any preview to match.
    // Retries for one turn are sequential so their snapshots cannot race.
    /* oxlint-disable no-await-in-loop */
    for (const delay of [0, 1000, 3000, 10000, 30000]) {
      await abortableDelay(delay, controller.signal);
      if (!current()) return;
      await reconcileOnReconnect(id, set, get, ignored, true, true);
    }
    /* oxlint-enable no-await-in-loop */
  })();
}

interface ReconnectReconciliation {
  controller: AbortController;
  promise: Promise<void>;
  cancel: () => void;
}
const reconnectReconciliations = new WeakMap<AbortController, ReconnectReconciliation>();

/** Stop waiting on shared bootstrap metadata without cancelling another view's query. */
function awaitReconnectBootstrap<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(new DOMException("Reconciliation cancelled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    request.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}
const snapshotBackfills = new WeakMap<
  AbortController,
  {
    generation: number;
    reader: SnapshotBackfill<ConversationItem>;
  }
>();

interface BootstrapMetadata {
  session: Promise<Session>;
  todosBeforeFetch: ConversationState["todos"];
  launchBeforeFetch: ConversationState["mcpStartupLaunch"] | undefined;
  statusBeforeFetch?: ChatState;
}

function reconcileOnReconnect(
  id: string,
  set: Setter,
  get: Getter,
  ignoredNativeMessageIds: Set<string> = new Set<string>(),
  bounded = false,
  itemsOnly = false,
  bootstrap?: BootstrapMetadata,
  signal?: AbortSignal,
): Promise<void> {
  const binding = get().abortController;
  if (binding?.signal.aborted || signal?.aborted) return Promise.resolve();
  const existing = binding && reconnectReconciliations.get(binding);
  if (existing && !existing.controller.signal.aborted) {
    if (!signal) return existing.promise;
    signal.addEventListener("abort", existing.cancel, { once: true });
    return existing.promise.finally(() => signal.removeEventListener("abort", existing.cancel));
  }
  const controller = new AbortController();
  const cancel = () => {
    controller.abort();
    if (binding && reconnectReconciliations.get(binding)?.controller === controller)
      snapshotBackfills.delete(binding);
  };
  const owners = [binding?.signal, signal].filter((owner): owner is AbortSignal => Boolean(owner));
  for (const owner of owners) owner.addEventListener("abort", cancel, { once: true });
  const reconciliation = backfillOnReconnect(
    id,
    set,
    get,
    ignoredNativeMessageIds,
    bounded,
    itemsOnly,
    bootstrap,
    controller.signal,
    cancel,
  )
    .catch((error: unknown) => {
      if (!controller.signal.aborted)
        console.warn(`Session ${id}: history reconciliation failed`, error);
    })
    .finally(() => {
      for (const owner of owners) owner.removeEventListener("abort", cancel);
      if (binding && reconnectReconciliations.get(binding)?.controller === controller)
        reconnectReconciliations.delete(binding);
    });
  if (binding)
    reconnectReconciliations.set(binding, { controller, promise: reconciliation, cancel });
  return reconciliation;
}

async function backfillOnReconnect(
  id: string,
  set: Setter,
  get: Getter,
  ignoredNativeMessageIds: Set<string> = new Set<string>(),
  bounded = false,
  itemsOnly = false,
  bootstrap: BootstrapMetadata | undefined,
  signal: AbortSignal,
  cancel: () => void,
): Promise<void> {
  if (queryClient === null) return;
  const stateBeforeFetch = get();
  const bindingController = stateBeforeFetch.abortController;
  const launchBeforeFetch = bootstrap
    ? bootstrap.launchBeforeFetch
    : mcpStartupBeforeSnapshot(id, get());
  const todosBeforeFetch = bootstrap ? bootstrap.todosBeforeFetch : get().todos;
  const blocksBeforeFetch = stateBeforeFetch.blocks;
  const responseBeforeFetch = stateBeforeFetch.activeResponse;
  // History recovery can outlast a live turn transition or a status-only
  // read. The older metadata must not reopen or settle that newer turn.
  const readStatusPatch = (session: Session, state: ChatState): Partial<ChatState> =>
    !itemsOnly && sameTurnState(bootstrap?.statusBeforeFetch ?? stateBeforeFetch, state)
      ? reconnectStatusPatch(session, state, launchBeforeFetch, todosBeforeFetch)
      : {};
  if (!bounded && bindingController) snapshotBackfills.delete(bindingController);
  // Captured before any await: the ids rendered BEFORE the gap. The overlap
  // check below must not be satisfied by items the reconnected pump appends
  // while we fetch — those are at the new end of the transcript, not proof
  // the fetched window reaches back to the pre-gap one.
  const preGapIds = new Set(
    get()
      .blocks.map((b) => b.ctx.itemId)
      .filter((iid): iid is string => Boolean(iid)),
  );
  // Same pre-gap capture for elicitation cards: only cards rendered
  // before the snapshot fetch are eligible for its flips — see
  // `reconcileElicitationBlocks`.
  const preGapElicitations = captureElicitationIdsByStatus(get().blocks);
  // A window reset mid-fetch (A→B→A revisit, rebind) defeats the id check alone.
  const generation = get().historyGeneration;
  const routing = sessionRoutingSnapshot(id);
  const readerScope = transcriptReaderScope();
  const entry = conversationRegistry.peek(id);
  const cacheBeforeFetch = queryClient.getQueryData(["session", id]);
  const stale = (): boolean =>
    signal.aborted ||
    isConversationDisposed(id) ||
    conversationRegistry.peek(id) !== entry ||
    transcriptReaderScope() !== readerScope ||
    bindingController?.signal.aborted === true ||
    get().abortController !== bindingController ||
    get().historyGeneration !== generation ||
    sessionRoutingSnapshot(id) !== routing ||
    (itemsOnly && get().activeResponse !== responseBeforeFetch);
  const stopSiblingOnFailure = <T>(request: Promise<T>): Promise<T> =>
    request.catch((error: unknown) => {
      if (!signal.aborted) {
        if (!stale()) console.warn(`Session ${id}: history reconciliation failed`, error);
        cancel();
      }
      throw error;
    });
  // Keep owned requests accounted for until both have actually settled.
  const [metadata, history] = await Promise.allSettled([
    stopSiblingOnFailure(
      bootstrap
        ? awaitReconnectBootstrap(bootstrap.session, signal)
        : getSessionSlim(id, {
            signal,
            routingGuard: { isCurrent: () => !stale(), onApplied: () => {} },
          }),
    ),
    stopSiblingOnFailure(fetchSessionItemsPage(id, { signal })),
  ]);
  if (stale()) return;
  if (metadata.status === "rejected") throw metadata.reason;
  if (history.status === "rejected") throw history.reason;
  const session = metadata.value;
  const page = history.value;
  // Bootstrap owns its shared query. A live turn change can invalidate the
  // session without replacing its cached value, so check both before publishing.
  if (
    !bootstrap &&
    sameTurnState(stateBeforeFetch, get()) &&
    queryClient.getQueryData(["session", id]) === cacheBeforeFetch
  ) {
    // Keep the queue gate aligned with the native turn retained by reconnectStatusPatch.
    // A steer receipt is not a newer turn that should block the queue after idle.
    const snapshot =
      session.status === "running" && isSteerWrapper(stateBeforeFetch, session.activeResponseId)
        ? { ...session, activeResponseId: responseBeforeFetch?.responseId }
        : session;
    queryClient.setQueryData(["session", id], snapshot);
  }
  if (session.usageIncluded === false) void hydrateSessionUsage(id);

  // Page backwards until the fetched window reaches the pre-gap transcript
  // or the conversation start. A single newest page is not enough: a gap
  // longer than one page would otherwise leave items no code path can ever
  // fetch (loadMoreHistory only pages older than the pre-gap window top).
  let items = page.items;
  let hasMore = page.hasMore;
  let usedLargePages = false;
  let covered = !hasMore || items.some((it) => preGapIds.has(it.id));
  if (bounded && bindingController) {
    let backfill = snapshotBackfills.get(bindingController);
    if (!backfill || backfill.generation !== generation) {
      backfill = { generation, reader: new SnapshotBackfill<ConversationItem>() };
      snapshotBackfills.set(bindingController, backfill);
    }
    try {
      const progress = await backfill.reader.read(
        page,
        preGapIds,
        (cursor) =>
          fetchSessionItemsPage(id, { olderThan: cursor, limit: HISTORY_REPAIR_PAGE_SIZE, signal }),
        () => !stale(),
        RECONNECT_BACKFILL_MAX_PAGES,
      );
      if (stale()) return;
      if (!progress.complete) {
        if (!itemsOnly) set((state) => readStatusPatch(session, state));
        return;
      }
      items = progress.items;
      hasMore = progress.hasMore;
      covered = true;
    } catch (error) {
      if (stale()) return;
      throw error;
    }
  }
  // Each page starts before the cursor returned by the prior page.
  /* oxlint-disable no-await-in-loop */
  for (let fetched = 1; !covered; fetched += 1) {
    const cursor = items[0]?.id;
    if (!cursor) break;
    let older: SessionItemsPage;
    try {
      usedLargePages ||= fetched >= RECONNECT_BACKFILL_MAX_PAGES;
      older = await fetchSessionItemsPage(id, {
        signal,
        olderThan: cursor,
        // Long gaps use larger pages rather than discarding the reader's
        // already-loaded history when the small-page budget is exhausted.
        ...(fetched >= RECONNECT_BACKFILL_MAX_PAGES ? { limit: HISTORY_REPAIR_PAGE_SIZE } : {}),
      });
    } catch (error) {
      // A cursor whose item was deleted can never be paged past. Stop the
      // backfill with the gap still uncovered so the full rehydrate below
      // runs, instead of leaving items no path can fetch.
      if (stale()) return;
      if (isStaleCursorError(error)) break;
      throw error;
    }
    if (stale()) return;
    items = [...older.items, ...items];
    hasMore = older.hasMore;
    covered = !hasMore || older.items.some((it) => preGapIds.has(it.id));
    if (older.items.length === 0) break; // no progress; avoid refetching the same cursor
  }
  /* oxlint-enable no-await-in-loop */
  if (covered && usedLargePages) {
    // A long backfill can outlive a final native commit whose live frame was
    // missed; refresh its tail once without replacing the retained window.
    try {
      const latest = await fetchSessionItemsPage(id, { limit: HISTORY_REPAIR_PAGE_SIZE, signal });
      if (stale()) return;
      const seen = new Set(items.map((item) => item.id));
      items = [...items, ...latest.items.filter((item) => !seen.has(item.id))];
    } catch (error) {
      if (stale()) return;
      throw error;
    }
  }
  if (stale()) return;
  const firstOverlap = items.findIndex((item) => preGapIds.has(item.id));
  if (firstOverlap > 0) items = items.slice(firstOverlap);
  const snapshotNativeMessageIds = nativeCompletedMessageIds(items);
  snapshotNativeMessageIds.forEach((messageId) => ignoredNativeMessageIds.add(messageId));
  if (!covered) {
    await rehydrateWindowOnReconnect(
      id,
      session,
      preGapIds,
      preGapElicitations,
      set,
      get,
      ignoredNativeMessageIds,
      readStatusPatch,
      signal,
    );
    return;
  }

  const snapshotBlocks = snapshotTranscriptBlocks(id, items, session);
  void reconcileHeldQueue(id, snapshotBlocks, session);
  const snapshotPending = pendingElicitationBlocksFromSnapshot(session);
  const snapshotItemIds = new Set([...items.map((it) => it.id), ...waitingInputIds(session)]);
  set((s) => {
    const refreshed = updateLoadedResourceItems(
      s.blocks,
      snapshotBlocks.filter((block) => block.type === "native_tool").map((block) => block.data),
      blocksBeforeFetch,
    );
    const currentBlocks = refreshItemPositions(
      withoutNativePreviews(refreshed, snapshotNativeMessageIds),
      snapshotBlocks,
    );
    const seen = new Set(
      currentBlocks.map((b) => b.ctx.itemId).filter((iid): iid is string => Boolean(iid)),
    );
    const unseen = snapshotBlocks.filter((b) => b.ctx.itemId && !seen.has(b.ctx.itemId));
    const reconciledBlocks = currentBlocks;
    const patch: Partial<ChatState> = {
      ...readStatusPatch(session, s),
      // A gap-committed item can be a send whose POST died in the gap: it
      // retracts the draft, or marks it refused when the snapshot says the
      // runner rejected the forward (see `reconcileSendDraftWithSnapshot`).
      ...(!itemsOnly ? reconcileSendDraftWithSnapshot(s, snapshotItemIds, session) : {}),
    };
    let nextBlocks = reconciledBlocks;
    if (unseen.length > 0) {
      // Splice the gap's committed items ahead of the active turn's
      // replayed in-flight region (its itemId-less blocks, rebuilt by the
      // pump at the tail). With no replay region yet, anchor AFTER the
      // rid's last block: the rid's gap items are newer than its pre-gap
      // committed blocks, so before-its-first would invert the bubble.
      // No rid blocks at all: append; the later replay lands after.
      const rid = s.activeResponse?.state === "streaming" ? s.activeResponse.responseId : null;
      // A card answered before the gap whose call the gap persisted comes
      // back rebuilt in `unseen` — drop the live copy before anchoring.
      const kept = withoutRebuiltUserInputCards(reconciledBlocks, unseen);
      let at = -1;
      if (rid) {
        at = kept.findIndex((b) => b.ctx.responseId === rid && !b.ctx.itemId);
        if (at === -1) {
          const lastRid = kept.findLastIndex((b) => b.ctx.responseId === rid);
          if (lastRid !== -1) at = lastRid + 1;
        }
      }
      nextBlocks = insertRecoveredBlocks(kept, snapshotBlocks, at >= 0 ? at : kept.length);
    }
    if (!itemsOnly)
      nextBlocks = withoutDeliveredSendFailureCards(
        nextBlocks,
        snapshotItemIds,
        committedUserTextsOf(unseen),
        session,
      );
    // Recover elicitation state the dead socket swallowed: gap-fired
    // prompts, gap-resolved cards, and re-parked prompts whose card
    // was auto-cleared. Items can't resupply these (elicitations are
    // never items), so this is the only path that fixes them short of
    // a full page refresh.
    const reconciled = itemsOnly
      ? null
      : reconcileElicitationBlocks(
          nextBlocks,
          snapshotPending,
          preGapElicitations.pending,
          preGapElicitations.autoResolved,
          preGapElicitations.cards,
        );
    if (reconciled !== null) nextBlocks = reconciled;
    nextBlocks =
      snapshotCompactionSpinners(nextBlocks, s.activeResponse, patch.activeResponse) ?? nextBlocks;
    return {
      ...patch,
      ...reconcileExactPendingInputs(
        itemsOnly
          ? reconcileRecoveredQuestions(nextBlocks, id)
          : withWaitingInputs(nextBlocks, session, preGapIds),
        s,
        itemsOnly
          ? s.pendingUserMessages
          : reconcilePendingMessages(s.pendingUserMessages, unseen, session),
      ),
    };
  });
  if (!itemsOnly && get().isNativeTerminalSession) void refreshServerQueue(id);
}

// Presence uses a small socket message on the shared transport.
// Legacy SSE-only servers still receive idle changes by recycling their attempt.
const presenceAttemptControllers = new Set<AbortController>();
const multiplexedAttempts = new WeakSet<AbortController>();

function transcriptCursorScope(id: string): string {
  return JSON.stringify([
    getTriuneServerIdentity(),
    getBasePath(),
    getCurrentUserId(),
    id,
    getSessionHost(id),
  ]);
}

function earlierHistoryPosition(current: number | null, candidate: unknown): number | null {
  const position = itemPosition(candidate);
  return position === undefined
    ? current
    : current === null
      ? position
      : Math.min(current, position);
}

function canonicalHistoryWindow(
  state: ConversationState,
  event: SessionSyncEvent,
  blocks: AnyBlock[],
): Pick<ConversationState, "hasMoreHistory" | "oldestItemId" | "historyWindowStartPosition"> {
  if (event.windowStartPosition !== undefined) {
    // An older page may finish while the captured reset is still arriving.
    if (
      state.historyWindowStartPosition !== null &&
      state.historyWindowStartPosition < event.windowStartPosition
    ) {
      return {
        hasMoreHistory: state.hasMoreHistory,
        oldestItemId: state.oldestItemId,
        historyWindowStartPosition: state.historyWindowStartPosition,
      };
    }
    return {
      hasMoreHistory: event.hasOlderItems!,
      oldestItemId: event.firstItemId!,
      historyWindowStartPosition: event.windowStartPosition,
    };
  }
  const first = blocks.find((block) => itemPosition(block.ctx.position) !== undefined);
  return {
    hasMoreHistory: false,
    oldestItemId: first?.ctx.itemId ?? null,
    historyWindowStartPosition: first?.ctx.position ?? null,
  };
}

/** Restore a retired reader's extent before binding; the cache owner restores its anchor separately. */
export function restoreConversationHistoryExtent(id: string, earliestPosition: number): void {
  if (itemPosition(earliestPosition) === undefined) return;
  const entry = conversationRegistry.peek(id);
  if (!entry || entry.disposed) return;
  const state = entry.getState();
  if (
    state.historyWindowStartPosition !== null &&
    state.historyWindowStartPosition <= earliestPosition
  )
    return;
  if (state.abortController) conversationSynchronization(state.abortController).cursor = undefined;
  setterFor(id)({
    historyWindowRestorePosition: earlierHistoryPosition(
      state.historyWindowRestorePosition,
      earliestPosition,
    ),
    transcriptCheckpoint: null,
  });
}

/** Extend an observed window for an exact search/reader target through ordinary older paging. */
export async function revealConversationHistoryPosition(
  id: string,
  position: number,
): Promise<boolean> {
  if (itemPosition(position) === undefined) return false;
  const entry = conversationRegistry.peek(id);
  if (!entry || entry.disposed) return false;
  const binding = entry.getState().abortController;
  // Each older page depends on the preceding canonical cursor.
  /* oxlint-disable no-await-in-loop */
  while (
    conversationRegistry.peek(id) === entry &&
    !entry.disposed &&
    entry.getState().abortController === binding &&
    !binding?.signal.aborted
  ) {
    const state = entry.getState();
    if (state.historyWindowStartPosition !== null && state.historyWindowStartPosition <= position)
      return true;
    if (!state.hasMoreHistory || state.loadingMoreHistory) return false;
    const cursor = state.oldestItemId;
    await useChatStore.getState().loadMoreHistory(id);
    if (entry.getState().oldestItemId === cursor) return false;
  }
  /* oxlint-enable no-await-in-loop */
  return false;
}

function hasTranscriptTarget(blocks: AnyBlock[], itemId: string): boolean {
  return (
    transcriptIndex(blocks).items.has(itemId) ||
    blocks.some((block) => block.ctx.responseId === itemId || block.ctx.aliases?.includes(itemId))
  );
}

export interface TranscriptHistoryWindow {
  anchorId: string;
  blocks: AnyBlock[];
  hasOlder: boolean;
  hasNewer: boolean;
  loading: "older" | "newer" | null;
}

interface ReaderHistory {
  items: ConversationItem[];
  window: TranscriptHistoryWindow;
}

interface ReaderHistorySlot {
  history?: ReaderHistory;
  request?: object;
}

// Reader history is a presentation window. Keep it out of the canonical
// transcript so stream delivery, other panes and the live cursor are untouched.
const transcriptHistorySlots = new WeakMap<ConversationEntry, Map<string, ReaderHistorySlot>>();
const transcriptHistoryChanges = createStore(() => 0);

function transcriptHistorySlot(conversationId: string, viewId: string, create = false) {
  const entry = conversationRegistry.peek(conversationId);
  if (!entry || entry.disposed) return;
  const scope = transcriptReaderScope();
  const key = JSON.stringify([scope, viewId]);
  let slots = transcriptHistorySlots.get(entry);
  if (!slots && create) {
    slots = new Map();
    transcriptHistorySlots.set(entry, slots);
  }
  if (!slots) return;
  let slot = slots.get(key);
  if (!slot && create) {
    slot = {};
    slots.set(key, slot);
  }
  if (!slot) return;
  return { entry, scope, key, slots, slot };
}

function publishTranscriptHistory(): void {
  transcriptHistoryChanges.setState((version) => version + 1);
}

export function getTranscriptHistoryWindow(
  conversationId: string,
  viewId: string,
): TranscriptHistoryWindow | undefined {
  return transcriptHistorySlot(conversationId, viewId)?.slot.history?.window;
}

export function useTranscriptHistoryWindow(
  conversationId: string | null | undefined,
  viewId: string | undefined,
): TranscriptHistoryWindow | undefined {
  return useStore(transcriptHistoryChanges, () =>
    conversationId && viewId ? getTranscriptHistoryWindow(conversationId, viewId) : undefined,
  );
}

export function closeTranscriptHistoryWindow(conversationId: string, viewId: string): void {
  const owner = transcriptHistorySlot(conversationId, viewId);
  if (!owner) return;
  owner.slots.delete(owner.key);
  if (owner.slot.history) publishTranscriptHistory();
}

function currentTranscriptHistoryRequest(
  conversationId: string,
  owner: NonNullable<ReturnType<typeof transcriptHistorySlot>>,
  request: object,
  signal: AbortSignal,
): boolean {
  return (
    !signal.aborted &&
    !owner.entry.disposed &&
    conversationRegistry.peek(conversationId) === owner.entry &&
    transcriptReaderScope() === owner.scope &&
    owner.slots.get(owner.key) === owner.slot &&
    owner.slot.request === request
  );
}

async function openTranscriptHistoryWindow(
  conversationId: string,
  viewId: string,
  itemId: string,
  signal: AbortSignal,
  restoreViewport = false,
): Promise<boolean> {
  if (signal.aborted) return false;
  const owner = transcriptHistorySlot(conversationId, viewId, true);
  if (!owner) return false;
  const { entry, slot } = owner;
  if (slot.history && hasTranscriptTarget(slot.history.window.blocks, itemId)) {
    slot.request = undefined;
    if (slot.history.window.loading) {
      slot.history.window = { ...slot.history.window, loading: null };
      publishTranscriptHistory();
    }
    return true;
  }
  const live = entry.getState();
  if (hasTranscriptTarget(live.blocks, itemId)) {
    closeTranscriptHistoryWindow(conversationId, viewId);
    return true;
  }

  const request = {};
  slot.request = request;
  const current = () => currentTranscriptHistoryRequest(conversationId, owner, request, signal);
  try {
    // A saved top row needs context beneath it to recreate the viewport.
    const afterCount = restoreViewport ? Math.floor(SESSION_HISTORY_PAGE_SIZE / 2) : 0;
    const beforeCount = SESSION_HISTORY_PAGE_SIZE - 1 - afterCount;
    const page = await fetchSessionItemsAround(conversationId, itemId, signal, afterCount);
    if (!current()) return false;
    const anchorIndex = page.items.findIndex((item) => item.id === itemId);
    const responseIndex =
      anchorIndex < 0
        ? page.items.findLastIndex((item) => item.response_id === itemId)
        : anchorIndex;
    if (responseIndex < 0) return false;
    const blocks = itemsToBlocks(page.items);
    if (!hasTranscriptTarget(blocks, itemId)) return false;
    slot.history = {
      items: page.items,
      window: {
        anchorId: itemId,
        blocks,
        // Around-item reports more on either side. An underfilled side is exhausted.
        hasOlder: page.hasMore && responseIndex >= beforeCount,
        hasNewer:
          !restoreViewport || (page.hasMore && page.items.length - 1 - responseIndex >= afterCount),
        loading: null,
      },
    };
    publishTranscriptHistory();
    return true;
  } catch (error) {
    if (!current() || isStaleCursorError(error)) return false;
    throw error;
  } finally {
    if (slot.request === request) {
      slot.request = undefined;
      if (slot.history?.window.loading) {
        slot.history.window = { ...slot.history.window, loading: null };
        publishTranscriptHistory();
      }
    }
  }
}

export async function pageTranscriptHistoryWindow(
  conversationId: string,
  viewId: string,
  direction: "older" | "newer",
  signal: AbortSignal,
  limit = SESSION_HISTORY_PAGE_SIZE,
  beforeCommit?: () => Promise<void>,
): Promise<boolean> {
  const owner = transcriptHistorySlot(conversationId, viewId);
  const history = owner?.slot.history;
  if (!owner || !history || owner.slot.request || signal.aborted) return false;
  const older = direction === "older";
  if (!(older ? history.window.hasOlder : history.window.hasNewer)) return false;
  const cursor = older ? history.items[0]?.id : history.items.at(-1)?.id;
  if (!cursor) return false;

  const request = {};
  owner.slot.request = request;
  history.window = { ...history.window, loading: direction };
  publishTranscriptHistory();
  const current = () => currentTranscriptHistoryRequest(conversationId, owner, request, signal);
  try {
    let page: SessionItemsPage;
    if (older) {
      page = await fetchSessionItemsPage(conversationId, { olderThan: cursor, limit, signal });
    } else {
      const params = new URLSearchParams({
        order: "asc",
        limit: String(limit),
        after: cursor,
      });
      const response = await authenticatedFetch(
        `/v1/sessions/${encodeURIComponent(conversationId)}/items?${params}`,
        { signal },
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
      const wire = (await response.json()) as { data: ConversationItem[]; has_more: boolean };
      page = { items: wire.data, hasMore: wire.has_more };
    }
    if (beforeCommit && current()) await beforeCommit();
    if (!current()) return false;
    const seen = new Set(history.items.map((item) => item.id));
    const additions = page.items.filter((item) => !seen.has(item.id));
    history.items = older ? [...additions, ...history.items] : [...history.items, ...additions];
    history.window = {
      ...history.window,
      blocks: additions.length ? itemsToBlocks(history.items) : history.window.blocks,
      hasOlder: older ? page.hasMore && additions.length > 0 : history.window.hasOlder,
      hasNewer: older ? history.window.hasNewer : page.hasMore && additions.length > 0,
      loading: null,
    };
    return additions.length > 0;
  } catch (error) {
    if (!current() || isStaleCursorError(error)) return false;
    throw error;
  } finally {
    if (owner.slot.request === request) {
      owner.slot.request = undefined;
      if (history.window.loading) history.window = { ...history.window, loading: null };
      publishTranscriptHistory();
    }
  }
}

/** Reveal an exact item for a reader, or hydrate the contiguous legacy transcript. */
export async function revealConversationHistoryItem(
  id: string,
  itemId: string,
  signal: AbortSignal,
  readerViewId?: string,
): Promise<boolean> {
  if (readerViewId !== undefined)
    return openTranscriptHistoryWindow(id, readerViewId, itemId, signal);
  const entry = conversationRegistry.peek(id);
  if (!entry || entry.disposed || signal.aborted) return false;
  const initial = entry.getState();
  if (hasTranscriptTarget(initial.blocks, itemId)) return true;
  if (!initial.oldestItemId || !initial.hasMoreHistory || initial.loadingMoreHistory) return false;
  const scope = transcriptReaderScope();
  const current = () =>
    !entry.disposed &&
    conversationRegistry.peek(id) === entry &&
    transcriptReaderScope() === scope &&
    entry.getState().historyGeneration === initial.historyGeneration;
  const write = setterFor(id);
  write({ loadingMoreHistory: true });
  try {
    const around = await fetchSessionItemsAround(id, itemId, signal);
    if (!current() || signal.aborted) return false;
    const anchor = around.items.at(-1);
    if (
      !anchor ||
      (anchor.id !== itemId && anchor.response_id !== itemId) ||
      (anchor.position !== undefined &&
        initial.historyWindowStartPosition !== null &&
        anchor.position >= initial.historyWindowStartPosition)
    )
      return false;

    let cursor = initial.oldestItemId;
    const cursors = new Set([cursor, anchor.id]);
    const bridge: ConversationItem[][] = [];
    // The server returns a descending cursor through an exclusive range. Each
    // request is capped by the items endpoint, even for an old archived link.
    /* oxlint-disable no-await-in-loop */
    for (;;) {
      const gap = await fetchSessionItemsPage(id, {
        olderThan: cursor,
        newerThan: anchor.id,
        limit: 1000,
        signal,
      });
      if (!current() || signal.aborted) return false;
      bridge.push(gap.items);
      if (!gap.hasMore) break;
      const next = gap.items[0]?.id;
      if (!next || cursors.has(next)) return false;
      cursors.add(next);
      cursor = next;
    }
    /* oxlint-enable no-await-in-loop */

    const older = itemsToBlocks([...around.items, ...bridge.reverse().flat()]);
    write((state) => {
      const seen = transcriptIndex(state.blocks).items;
      return {
        blocks: [
          ...older.filter((block) => !block.ctx.itemId || !seen.has(block.ctx.itemId)),
          ...state.blocks,
        ],
        oldestItemId: around.items[0]!.id,
        hasMoreHistory: around.hasMore,
        historyWindowStartPosition: earlierHistoryPosition(
          state.historyWindowStartPosition,
          around.items[0]!.position,
        ),
      };
    });
    const first = around.items[0]!;
    if (current() && first.position !== undefined)
      recordTranscriptLoadedRange(id, first.position, first.id, scope);
    return current() && hasTranscriptTarget(entry.getState().blocks, itemId);
  } catch (error) {
    if (!current() || signal.aborted || isStaleCursorError(error)) return false;
    throw error;
  } finally {
    if (current()) write({ loadingMoreHistory: false });
  }
}
/** Restore one reader without taking ownership of its conversation's observation. */
export async function hydrateTranscriptReader({
  conversationId: id,
  checkpoint,
  signal,
  readerViewId,
}: Parameters<Parameters<typeof setTranscriptReaderHydrator>[0]>[0] & {
  readerViewId?: string;
}): Promise<boolean> {
  const entry = conversationRegistry.peek(id);
  const scope = transcriptReaderScope();
  const cursorScope = transcriptCursorScope(id);
  if (!entry || entry.disposed || signal.aborted) return false;
  const current = () =>
    !signal.aborted &&
    !entry.disposed &&
    conversationRegistry.peek(id) === entry &&
    transcriptReaderScope() === scope &&
    transcriptCursorScope(id) === cursorScope;
  const waitFor = (ready: () => boolean): Promise<boolean> =>
    new Promise((resolve) => {
      const finish = (value: boolean) => {
        unsubscribe();
        unsubscribeDisposed();
        signal.removeEventListener("abort", check);
        resolve(value);
      };
      const check = () => {
        if (!current()) finish(false);
        else if (ready()) finish(true);
      };
      const unsubscribe = conversationRegistry.subscribe((changedId) => {
        if (changedId === id) check();
      });
      const unsubscribeDisposed = conversationRegistry.subscribeDisposed((changedId) => {
        if (changedId === id) finish(false);
      });
      signal.addEventListener("abort", check, { once: true });
      check();
    });
  const initialized = await waitFor(() => {
    const state = entry.getState();
    return (
      !state.loadingConversation &&
      (state.historyGeneration > 0 || state.transcriptCheckpoint !== null)
    );
  });
  if (!initialized || !current()) return false;
  const savedAnchor = checkpoint.snapshot?.atBottom ? undefined : checkpoint.snapshot?.anchorItemId;
  const searchAnchor = checkpoint.searchTarget?.itemId;
  if (readerViewId !== undefined) {
    const anchor = savedAnchor ?? searchAnchor;
    if (anchor) return openTranscriptHistoryWindow(id, readerViewId, anchor, signal, true);
    if (checkpoint.snapshot?.atBottom) return current();
    if (checkpoint.firstItemId) {
      return openTranscriptHistoryWindow(id, readerViewId, checkpoint.firstItemId, signal, true);
    }
  }
  // A bounded view can retain one viewport. Prefer the last reading position
  // when its saved search target is in a different part of the transcript.
  const targetIds = new Set(
    [savedAnchor, searchAnchor].filter((itemId): itemId is string => !!itemId),
  );
  if (targetIds.size) {
    /* oxlint-disable no-await-in-loop -- A second anchor can already be on the first range. */
    for (const itemId of targetIds) {
      if (!(await waitFor(() => !entry.getState().loadingMoreHistory))) return false;
      if (!(await revealConversationHistoryItem(id, itemId, signal, readerViewId))) return false;
    }
    /* oxlint-enable no-await-in-loop */
    return current();
  }
  if (checkpoint.snapshot?.atBottom) return current();
  const extentLoaded = () =>
    checkpoint.loadedMinPosition === undefined ||
    (entry.getState().historyWindowStartPosition !== null &&
      entry.getState().historyWindowStartPosition! <= checkpoint.loadedMinPosition);
  if (!extentLoaded() && checkpoint.firstItemId) {
    if (!(await waitFor(() => !entry.getState().loadingMoreHistory))) return false;
    await revealConversationHistoryItem(id, checkpoint.firstItemId, signal);
    return current() && extentLoaded();
  }
  // Older checkpoints can store a position without a durable item ID.
  /* oxlint-disable no-await-in-loop */
  while (current() && !extentLoaded()) {
    const state = entry.getState();
    if (state.loadingMoreHistory) {
      if (!(await waitFor(() => !entry.getState().loadingMoreHistory)) || !current()) return false;
      continue;
    }
    if (!state.hasMoreHistory || !state.oldestItemId) return false;
    const previousCursor = state.oldestItemId;
    await useChatStore.getState().loadMoreHistory(id);
    if (!current()) return false;
    if (entry.getState().oldestItemId === previousCursor) return false;
  }
  /* oxlint-enable no-await-in-loop */
  return current() && extentLoaded();
}
setTranscriptReaderHydrator(hydrateTranscriptReader);

const presenceIdle = createPresenceIdleTracker({
  onFlip: () => {
    sessionUpdatesSocket.reportPresence(presenceIdle.idleNow());
    // Copy first: aborting settles each attempt's `finally`, which mutates
    // this set while we iterate it.
    for (const controller of [...presenceAttemptControllers])
      if (!multiplexedAttempts.has(controller)) controller.abort();
  },
});

// ── Stream liveness ─────────────────────────────────────────────────
// When bytes last arrived on each live stream attempt (heartbeats
// included), stamped from the moment the attempt starts. Lets the fast
// paths below tell a stream that is merely quiet from one that is
// probably dead — tracked per attempt, since background conversations
// hold streams of their own.
const streamAttemptActivity = new Map<AbortController, number>();

// Two missed 15 s server heartbeats plus slack. Deliberately shorter than
// the stall guard's own window (`SSE_STALL_TIMEOUT_MS`): the guard is the
// ceiling; these event-driven checks make the common cases immediate.
export const SSE_STALE_RECYCLE_MS = 35_000;

/**
 * Recycle every live stream attempt that looks dead — no bytes for
 * `SSE_STALE_RECYCLE_MS` while its connection is supposedly up.
 *
 * Fired on the two moments a half-open socket is most likely to be
 * discovered: the tab becoming visible again (wake from sleep) and the
 * browser regaining network. Aborting only the per-attempt controller
 * funnels each pump into its normal reconnect + snapshot reconcile
 * (background pumps add their own jitter); a healthy stream (fresh
 * bytes) is left untouched, so alt-tabbing never churns connections.
 */
function recycleStreamIfStale(): void {
  const now = Date.now();
  // Copy first: aborting settles each attempt's `finally`, which deletes
  // from this map while we iterate it.
  for (const [attempt, lastActivityAt] of [...streamAttemptActivity]) {
    if (now - lastActivityAt > SSE_STALE_RECYCLE_MS) attempt.abort();
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    presenceIdle.handleVisibilityChange(document.hidden);
    if (!document.hidden) {
      recycleStreamIfStale();
      const { conversationId, queuedMessages, recoveredMessages } = useChatStore.getState();
      if (
        conversationId &&
        (recoveredMessages.some((row) => row.conversationId === conversationId) ||
          (serverOwnsMessageQueue() &&
            queuedMessages.some((message) => message.conversationId === conversationId)))
      )
        void refreshServerQueue(conversationId);
    }
  });
}
if (typeof window !== "undefined") {
  window.addEventListener("online", () => recycleStreamIfStale());
}

/**
 * Own the session SSE stream for the lifetime of a bound conversation,
 * reconnecting transparently across drops.
 *
 * One connection at a time: open `/stream`, pump it via
 * `pumpStreamEvents`, and on a `"dropped"` end (the reverse proxy ingress
 * recycling the long-lived HTTP/2 stream at its ~5-min cap, or any
 * connection break) re-subscribe after a jittered backoff. Stops only on
 * intentional teardown (`"aborted"` — switchTo / unmount), a conversation
 * switch (`"switched"`), a deliberate server close (`"server_closed"` —
 * the `[DONE]` sentinel), or a permanent open failure (401/403/404).
 *
 * `abortController` is held across reconnect attempts (so `send`'s
 * `ensureBoundSession` doesn't see a dead binding and rebind redundantly
 * during a transient gap) and cleared only when this loop exits.
 *
 * On a re-connect — but not the first connect, whose snapshot `bindStream`
 * already hydrates — the loop drops the stale in-flight bubble and
 * reconciles the committed snapshot concurrently with the live pump, so
 * the server's replay rebuilds the streaming turn without duplication and
 * a gap-completed turn isn't lost.
 */
export async function startStreamPump(
  id: string,
  controller: AbortController,
  set: Setter,
  get: Getter,
  ignoredNativeMessageIds: Set<string> = new Set<string>(),
  reconcileFirstOpen = false,
  observationController: AbortController = controller,
  onStreamOpened?: () => void,
  sharedSocket?: boolean,
): Promise<void> {
  nativePreviewTombstonesByController.set(controller, ignoredNativeMessageIds);
  let reconcileAfterSlotWait = reconcileFirstOpen;
  let failedOpens = 0;
  const runGuardedStatusReconcile = (): void => {
    void reconcileActiveSessionStatus(id, controller, set, get);
  };
  const reconcileBusySession = () => {
    const state = get();
    if (
      state.sessionStatus === "running" ||
      state.sessionStatus === "waiting" ||
      state.status === "streaming" ||
      state.activeResponse?.state === "streaming" ||
      state.backgroundTaskCount > 0
    )
      runGuardedStatusReconcile();
  };
  const statusReconcileTimer =
    typeof window === "undefined"
      ? null
      : window.setInterval(
          (sharedSocket ?? sessionUpdatesSocket.supportsTranscripts())
            ? reconcileBusySession
            : runGuardedStatusReconcile,
          ACTIVE_SESSION_STATUS_RECONCILE_INTERVAL_MS,
        );
  // Pending post-reconnect catch-up timers. Tracked so each reconnect cancels
  // the previous burst before scheduling a new one — otherwise recurring
  // reconnects (the ~5-min ingress recycle) would accumulate timers on the
  // long-lived controller. Cleared on teardown in the outer `finally`.
  let catchupTimers: number[] = [];
  const clearCatchupTimers = (): void => {
    for (const timer of catchupTimers) window.clearTimeout(timer);
    catchupTimers = [];
  };
  // Re-read at each catch-up delay, replacing any prior burst: the full status if asked
  // (on screen only) and, while a launch shows, its stage on screen or not.
  const scheduleStatusCatchup = (checkStatus?: () => void): void => {
    if (typeof window === "undefined") return;
    clearCatchupTimers();
    catchupTimers = RECONNECT_STATUS_CATCHUP_DELAYS_MS.map((delayMs) =>
      window.setTimeout(() => {
        if (observationController.signal.aborted || isConversationDisposed(id)) return;
        checkStatus?.();
        const launch = get().sandboxStatus;
        if (launch !== null && launch.stage !== "failed") void reconcileLaunchStatus(id, set, get);
      }, delayMs),
    );
  };
  // Consecutive 404s only — reset on any non-404 outcome (success or a
  // different-status failure), so a 404 has to persist across attempts to
  // count toward the cap below.
  let consecutive404s = 0;
  // Ordinary failed opens still use bindStream's initial snapshot; successful
  // connections and host readdresses need reconnect reconciliation.
  let hasConnected = false;
  let previousStreamEpoch: string | null = null;
  const nativePreviewBaselines = new Map<string, string>();
  // A host can be learned while an open is pending or backing off; the bind
  // snapshot may predate that gap even without a successful open.
  let hostReaddressed = false;
  // The host the latest open was addressed to, and that open while it is live.
  let openedHost = getSessionHost(id);
  let liveAttempt: AbortController | null = null;
  const unsubscribeHost = isHostRoutingEnabled()
    ? subscribeSessionHostChanges(() => {
        const host = getSessionHost(id);
        if (host !== null && host !== openedHost) {
          hostReaddressed = true;
          liveAttempt?.abort();
        }
      })
    : undefined;
  // A reconnect loop is inherently sequential — open → pump → reconnect —
  // so its awaits cannot be parallelized; no-await-in-loop doesn't apply.
  /* eslint-disable no-await-in-loop */
  try {
    while (!observationController.signal.aborted && !isConversationDisposed(id)) {
      // Back off only between consecutive failed opens. A drop after a
      // healthy connection (the benign ~5-min ingress recycle) leaves
      // failedOpens at 0, so it reconnects instantly with no delay.
      if (failedOpens > 0) {
        await abortableDelay(nextReconnectDelay(failedOpens), observationController.signal);
        if (observationController.signal.aborted || isConversationDisposed(id)) break;
      } else if (hasConnected && !sharedSocket && conversationRegistry.getActive()?.id !== id) {
        // Stagger a BACKGROUND conversation's reconnect. The ingress caps every
        // stream at ~5 minutes, and streams opened together recycle together, so
        // without this a tab holding N conversations fires N reconnects — each
        // with a snapshot + items fetch — in one burst. The conversation on
        // screen is never delayed.
        await abortableDelay(backgroundReconnectJitter(), observationController.signal);
        if (observationController.signal.aborted || isConversationDisposed(id)) break;
      }

      // Presence and host-routing changes recycle only this connection.
      // Outer aborts still cancel the live fetch and the whole binding.
      const attempt = new AbortController();
      const onOuterAbort = () => attempt.abort();
      observationController.signal.addEventListener("abort", onOuterAbort);
      presenceAttemptControllers.add(attempt);
      if (sharedSocket) multiplexedAttempts.add(attempt);
      // Stamped from attempt start so the wake fast-path can also recycle
      // an open that has hung past the stale window, not just a dead body.
      streamAttemptActivity.set(attempt, Date.now());
      openedHost = getSessionHost(id);
      liveAttempt = attempt;
      const receiptScope = transcriptReaderScope();
      let synchronization: SynchronizationAttempt | undefined;
      let releaseAdmission: (() => void) | undefined;
      try {
        const idle = presenceIdle.idleNow();
        let streamRes: Response | TranscriptResponse;
        let expectsInitialSync = false;
        try {
          const retained = get().transcriptCheckpoint;
          if (retained?.scope === transcriptCursorScope(id)) {
            if (conversationSynchronization(controller).cursor === undefined)
              conversationSynchronization(controller).cursor = retained.cursor;
          } else if (retained) {
            conversationSynchronization(controller).cursor = undefined;
            set({ transcriptCheckpoint: null });
          }
          const cursor: TranscriptCursor = {
            ...(conversationSynchronization(controller).cursor ?? { after_position: -1 }),
            ...((get().historyWindowRestorePosition ?? get().historyWindowStartPosition) !== null
              ? {
                  window_start_position: earlierHistoryPosition(
                    get().historyWindowStartPosition,
                    get().historyWindowRestorePosition,
                  )!,
                }
              : {}),
          };
          if (sharedSocket ?? sessionUpdatesSocket.supportsTranscripts()) {
            releaseAdmission = await sessionUpdatesSocket.reserveMembership(attempt.signal);
            synchronization = conversationSynchronization(controller).begin(
              true,
              (retry, reason) => {
                recordConvergence("recovery", {
                  conversationId: id,
                  ...synchronization!.identity,
                  reason,
                });
                if (retry) failedOpens++;
                attempt.abort();
              },
            );
          }
          const shared = synchronization
            ? await sessionUpdatesSocket.openTranscript(
                id,
                attempt.signal,
                cursor,
                idle,
                (event) => {
                  if (transcriptReaderScope() === receiptScope && synchronization!.current)
                    recordStreamReceipt(id, synchronization!, event);
                },
                synchronization.identity.attemptId,
              )
            : null;
          if (!shared && sharedSocket) return;
          if (!shared) {
            synchronization?.stop();
            synchronization = undefined;
          }
          if (shared) multiplexedAttempts.add(attempt);
          expectsInitialSync =
            shared !== null ||
            sessionUpdatesSocket.supportsTranscriptWindows() ||
            conversationSynchronization(controller).cursor !== undefined;
          streamRes =
            shared ??
            (await openSessionStream(id, attempt.signal, {
              idle,
              ...(sessionUpdatesSocket.supportsTranscriptWindows()
                ? {
                    initialLimit: INITIAL_WINDOW_ITEMS,
                    windowStartPosition: cursor.window_start_position,
                  }
                : {}),
              ...(conversationSynchronization(controller).cursor !== undefined
                ? {
                    afterPosition: cursor.after_position,
                    afterRevision: cursor.after_revision,
                    streamEpoch: cursor.stream_epoch,
                  }
                : {}),
            }));
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError") {
            if (observationController.signal.aborted || isConversationDisposed(id)) break;
            // Only the attempt was aborted; reopen with current presence
            // and host routing without discarding the stream binding.
            continue;
          }
          if (isConversationDisposed(id)) break;
          console.warn(`Session ${id}: stream connect failed, will retry`, err);
          failedOpens += 1;
          continue;
        }

        onStreamOpened?.();
        if (observationController.signal.aborted || isConversationDisposed(id)) break;
        if (!streamRes.ok || !streamRes.body) {
          // Release the unconsumed error-response body so the underlying fetch
          // connection is freed promptly rather than lingering across retries.
          void streamRes.body?.cancel().catch(() => {});
          // 401/403 won't fix themselves by retrying — give up and settle the
          // local send lifecycle so the user isn't left on a silent spinner.
          // `sessionStatus` is NOT touched: losing our stream says nothing
          // about what the agent is doing (it may well still be mid-turn), and
          // only the server may declare a session failed. The dropped stream
          // surfaces as offline liveness via ConnectionIndicator.
          if (streamRes.status === 401 || streamRes.status === 403) {
            console.warn(`Session ${id}: stream unavailable (${streamRes.status}), giving up`);
            failUnavailableStream(set, `stream unavailable (${streamRes.status})`);
            set({ status: "idle" });
            break;
          }
          // A reverse proxy routinely serves 404 for the stream route while
          // the backend container restarts, so treat it like a transient
          // failure up to a cap — only a 404 that outlives that window (a
          // truly deleted/invalid conversation) gives up.
          if (streamRes.status === 404) {
            consecutive404s += 1;
            if (consecutive404s > MAX_TRANSIENT_404_RETRIES) {
              console.warn(
                `Session ${id}: stream unavailable (404) after ${consecutive404s} attempts, giving up`,
              );
              // Local lifecycle only — see the 401/403 branch above for why
              // `sessionStatus` is left to the server.
              finalizeActive(set, "failed", "stream unavailable (404)", null);
              set({ status: "idle" });
              break;
            }
            console.warn(
              `Session ${id}: stream open failed (404, attempt ${consecutive404s}/${MAX_TRANSIENT_404_RETRIES}), will retry`,
            );
            failedOpens += 1;
            continue;
          }
          console.warn(`Session ${id}: stream open failed (${streamRes.status}), will retry`);
          failedOpens += 1;
          continue;
        }
        // An auth layer in front of the server (e.g. an expired app-ingress
        // session) can answer with a redirect the fetch follows to a 200
        // text/html login page. Pumping that body would end instantly
        // without `[DONE]` and reconnect with no backoff — a hot loop that
        // leaves the transcript silently frozen. Treat a non-SSE content
        // type as a failed open so it backs off like any other bad answer.
        const contentType = streamRes.headers.get("content-type") ?? "";
        if (
          !multiplexedAttempts.has(attempt) &&
          !contentType.toLowerCase().includes("text/event-stream")
        ) {
          void streamRes.body.cancel().catch(() => {});
          console.warn(`Session ${id}: stream open returned '${contentType}', will retry`);
          failedOpens += 1;
          continue;
        }

        const reconnecting = hasConnected || hostReaddressed || reconcileAfterSlotWait;
        reconcileAfterSlotWait = false;
        const streamEpoch = streamRes.headers.get("x-triune-stream-epoch");
        const replayPrefixes = new Map<string, string>();
        if (reconnecting && previousStreamEpoch && streamEpoch) {
          for (const block of get().blocks) {
            if (!isLiveProvisionalBlock(block) || block.type !== "text_done" || !block.ctx.itemId)
              continue;
            if (previousStreamEpoch !== streamEpoch)
              nativePreviewBaselines.set(block.ctx.itemId, block.fullText);
            replayPrefixes.set(
              block.ctx.itemId,
              nativePreviewBaselines.get(block.ctx.itemId) ?? "",
            );
          }
        }
        previousStreamEpoch = streamEpoch;
        if (!hasConnected) clearSseLog(id);
        hasConnected = true;
        hostReaddressed = false;
        // A multiplex Response is local; only completed sync acknowledges the subscription.
        if (!multiplexedAttempts.has(attempt)) failedOpens = 0;
        consecutive404s = 0;
        presenceIdle.noteReported(idle);
        streamAttemptActivity.set(attempt, Date.now());
        if (reconnecting) {
          dropEphemeralInFlightBlocks(id, set);
          if (queryClient) scheduleChildListRefetch(queryClient, id);
        }
        // Guard the byte stream with a silence watchdog: the server
        // heartbeats every 15 s, so a longer gap means a half-open socket
        // (laptop sleep, network path change, proxy reap). The guard ends
        // the stream like a transport drop, and this loop's reconnect +
        // reconcile resupplies whatever committed during the dead window —
        // without it the pump blocks in read() forever and the transcript
        // silently freezes until a page reload.
        const guardedBody = withStallGuard<Uint8Array | StreamEvent>(streamRes.body, {
          onActivity: () => {
            streamAttemptActivity.set(attempt, Date.now());
          },
          onStall: () =>
            console.warn(
              `Session ${id}: no stream bytes in ${SSE_STALL_TIMEOUT_MS} ms; reconnecting`,
            ),
        });
        // Start the pump, then reconcile the snapshot concurrently (race-safe
        // via itemId dedup) — mirrors bindStream's stream-then-snapshot order.
        const pumpPromise = pumpStreamEvents(
          id,
          guardedBody,
          observationController,
          set,
          get,
          undefined,
          ignoredNativeMessageIds,
          (retry) => {
            if (retry) failedOpens++;
            attempt.abort();
          },
          replayPrefixes,
          () => {
            failedOpens = 0;
            // Transcript replay omits ephemeral prompts, even in an idle chat.
            if (multiplexedAttempts.has(attempt)) {
              if (reconnecting) runGuardedStatusReconcile();
              else reconcileBusySession();
              // A resumed feed can replay the final row before metadata reaches idle.
              if (reconnecting) scheduleStatusCatchup(reconcileBusySession);
            }
          },
          expectsInitialSync,
          multiplexedAttempts.has(attempt),
          synchronization,
        );
        if (reconnecting && !multiplexedAttempts.has(attempt)) {
          // A transport drop must also release its pending snapshot reads.
          void pumpPromise.then(
            (reason) => {
              if (reason === "dropped" || reason === "aborted") attempt.abort();
            },
            () => attempt.abort(),
          );
          await reconcileOnReconnect(
            id,
            set,
            get,
            ignoredNativeMessageIds,
            false,
            false,
            undefined,
            attempt.signal,
          );
          // reconcileOnReconnect can read a stale "running" when the server
          // just restarted and hasn't reprocessed the turn's completion yet,
          // stranding the tab on "Working…" until the 60s periodic reconcile.
          // Re-read status a few times over the next ~20s so a status that
          // settles shortly after reconnect clears in seconds. Guarded +
          // idempotent, and scoped to the active conversation by
          // reconcileActiveSessionStatus itself.
          scheduleStatusCatchup(runGuardedStatusReconcile);
        } else {
          // A launch's `ready` sent before this first open subscribed is in no snapshot
          // read yet, so re-read its stage over the next ~20 s while it still shows.
          scheduleStatusCatchup();
        }
        let reason = await pumpPromise;

        // Presence or host changes abort only the attempt; a live outer
        // controller means the pump must reconnect and reconcile the gap.
        if (reason === "aborted" && !observationController.signal.aborted) {
          reason = "dropped";
        }
        // Only a transport drop is reconnectable; everything else ends the loop.
        if (reason !== "dropped") break;
        if (!observationController.signal.aborted && !isConversationDisposed(id)) {
          markLivePreviewsInterrupted(id, set);
        }
      } finally {
        releaseAdmission?.();
        synchronization?.stop();
        liveAttempt = null;
        observationController.signal.removeEventListener("abort", onOuterAbort);
        presenceAttemptControllers.delete(attempt);
        streamAttemptActivity.delete(attempt);
      }
    }
  } finally {
    unsubscribeHost?.();
    if (statusReconcileTimer !== null) window.clearInterval(statusReconcileTimer);
    clearCatchupTimers();
    if (observationController === controller && get().abortController === controller) {
      set({ abortController: null });
    }
  }
  /* eslint-enable no-await-in-loop */
}

// Spread background reconnects over a few seconds so N conversations recycling
// at the same ingress deadline don't fire N snapshot fetches at once. Small
// enough that a backgrounded conversation is still current well before the user
// could switch to it.
const BACKGROUND_RECONNECT_JITTER_MAX_MS = 3_000;

function backgroundReconnectJitter(): number {
  return Math.random() * BACKGROUND_RECONNECT_JITTER_MAX_MS;
}

/**
 * Coalesces a frame's worth of work onto a single callback.
 *
 * `schedule` is single-flight — calling it again while a frame is
 * already pending is a no-op, so N appends within one frame collapse
 * to one flush. `cancel` drops the pending frame without firing it.
 */
export interface FrameScheduler {
  schedule: (cb: () => void) => void;
  cancel: () => void;
}

/**
 * Default `FrameScheduler` backed by `requestAnimationFrame`, so block
 * appends paint at most once per browser frame. Falls back to a 0 ms
 * timer where rAF is absent (SSR / non-DOM); each pump owns its own
 * instance so cancelling one stream's frame can't drop another's.
 */
function createRafScheduler(): FrameScheduler {
  const raf: (cb: () => void) => number =
    typeof requestAnimationFrame === "function"
      ? (cb) => requestAnimationFrame(() => cb())
      : (cb) => setTimeout(cb, 0) as unknown as number;
  const caf: (handle: number) => void =
    typeof cancelAnimationFrame === "function"
      ? (handle) => cancelAnimationFrame(handle)
      : (handle) => clearTimeout(handle);
  let handle: number | null = null;
  return {
    schedule(cb) {
      if (handle !== null) return;
      handle = raf(() => {
        handle = null;
        cb();
      });
    },
    cancel() {
      if (handle !== null) {
        caf(handle);
        handle = null;
      }
    },
  };
}

/**
 * Why a single `pumpStreamEvents` connection ended — see that function's
 * `:returns:`. Only `"dropped"` is reconnectable.
 */
export type StreamEndReason = "aborted" | "switched" | "server_closed" | "dropped";

/**
 * Drive the session SSE stream → BlockStream reducer → state.blocks.
 *
 * Runs for the lifetime of the bound session. Exits on AbortError
 * (when switchTo aborts the controller to bind a different session).
 * Stream-delivered blocks plain-append; the renderer derives ordering
 * from their position in `blocks` plus any trailing entries in
 * `pendingUserMessages`.
 *
 * Batching: reducer-emitted blocks are buffered and flushed in a single
 * `set` per animation frame (`scheduler`), so a fast token stream that
 * emits dozens of `text_chunk` blocks per frame triggers one React
 * commit instead of dozens. The first content block of each response
 * flushes synchronously so first-token paint isn't delayed by a frame,
 * and the buffer is force-flushed before `response_end` side effects so
 * the terminal bubble state is never a frame behind.
 * Native text shares the scheduler and flushes before non-text events or
 * a final chunk, keeping previews ordered with approvals and persisted items.
 * A pending frame is
 * cancelled (and its buffer dropped) when the pump unwinds — switchTo /
 * abort — so a queued flush can't apply this stream's blocks onto a
 * different session.
 *
 * Dedupe: per-block itemId guard against snapshot collisions, checked
 * against both committed `blocks` and the not-yet-flushed buffer via
 * `seenItemIds`. Empty `itemId` means "no canonical id yet" (e.g.
 * text/reasoning chunks) and bypasses the dedupe.
 *
 * :param scheduler: frame batcher. Defaults to a rAF-backed scheduler;
 *     tests inject a manual one to fire flushes deterministically.
 * :returns: Why the connection ended, so the reconnect loop in
 *     `startStreamPump` can decide whether to re-subscribe:
 *     ``"aborted"`` (switchTo / unmount), ``"switched"`` (conversation
 *     changed mid-pump), ``"server_closed"`` (the server's ``[DONE]``
 *     sentinel — a deliberate close, don't reconnect), or ``"dropped"``
 *     (the byte stream ended or threw without ``[DONE]`` — a transport
 *     drop such as the reverse proxy ~5-min stream cap, reconnect).
 *     This function deliberately does NOT mark the session failed or
 *     clear `abortController`; the loop owns lifecycle so a transient
 *     drop doesn't flash a failure or trigger a redundant rebind.
 */

/** Whether a block is a provisional live-streaming text preview. */
function isLiveProvisionalBlock(b: AnyBlock): boolean {
  return b.ctx.itemId?.startsWith(LIVE_ITEM_PREFIX) ?? false;
}

/** Suppress future chunks for a provisional preview that is no longer valid. */
function ignoreLivePreview(block: AnyBlock | undefined, ignoredMessageIds: Set<string>): void {
  const itemId = block?.ctx.itemId;
  if (!itemId?.startsWith(LIVE_ITEM_PREFIX)) return;
  ignoredMessageIds.add(itemId.slice(LIVE_ITEM_PREFIX.length));
}

/** Return persisted native preview ids finalized by assistant messages. */
function nativeCompletedMessageIds(items: ConversationItem[]): Set<string> {
  return new Set(
    items
      .filter(
        (item): item is MessageItem =>
          isMessageItem(item) &&
          item.role === "assistant" &&
          typeof item.stream_message_id === "string" &&
          item.stream_message_id.length > 0,
      )
      .map((item) => item.stream_message_id!),
  );
}

/** Remove provisional previews whose authoritative snapshot item is present. */
function withoutNativePreviews(blocks: AnyBlock[], messageIds: Set<string>): AnyBlock[] {
  if (messageIds.size === 0) return blocks;
  return blocks.filter((block) => {
    const itemId = block.ctx.itemId;
    return (
      !itemId?.startsWith(LIVE_ITEM_PREFIX) ||
      !messageIds.has(itemId.slice(LIVE_ITEM_PREFIX.length))
    );
  });
}

/**
 * Build a provisional in-flight assistant-text block for live streaming.
 *
 * Shaped like a finalized `text_done` so the existing renderer draws it
 * as assistant text, and keyed with a synthetic `live:<messageId>` id
 * so it can be removed when the authoritative item lands.
 *
 * `responseId` is the LIVE TURN's id whenever one is streaming, so the
 * preview groups into that turn's bubble (`walkBubbles` groups by
 * response id). Giving it a synthetic id instead split one native turn
 * into several fragment bubbles while streaming that merged back into
 * one on reload — so a turn rendered differently live vs. reloaded, no
 * fragment had the process-plus-answer shape the "Worked for" fold
 * needs, and shifting fragment boundaries made the fold flicker. Falls
 * back to the synthetic id when no turn is streaming (a preview that
 * arrives before the turn's id is known must not join the PREVIOUS
 * turn's bubble).
 *
 * :param itemId: the provisional id, e.g. ``"live:2ca51d97-..."``.
 * :param text: the text accumulated so far, e.g. ``"Hello"``.
 * :param responseId: the live turn's id, or `itemId` when none.
 * :returns: a `TextDone` block ready to push into `blocks`.
 */
function makeLiveTextBlock(
  itemId: string,
  text: string,
  responseId: string,
  streamIndex?: number,
): TextDone {
  return {
    type: "text_done",
    // ``timestamp`` matches the reducer's monotonic source (not wall
    // clock); it is an ordering hint, not a displayed date.
    ctx: {
      agent: null,
      depth: 0,
      turn: 0,
      timestamp: performance.now() / 1000,
      responseId,
      itemId,
    },
    fullText: text,
    hasCodeBlocks: text.includes("```"),
    ...(streamIndex !== undefined ? { streamIndex } : {}),
  };
}

type NativeTextDelta = Extract<StreamEvent, { type: "text_delta" }> & {
  messageId: string;
  replayPrefix?: string;
};

/**
 * Fold a frame's native chunks into their preview blocks in one store write.
 *
 * The streamed text lives in `blocks` (not a separate lane) as a
 * provisional `text_done` block keyed `live:<messageId>`, inserted at the
 * position the first chunk arrived. The authoritative `text_done` removes
 * this provisional block before following the normal committed-item path.
 *
 * The server reconciles and deduplicates chunks, so each received delta is
 * appended directly.
 *
 * :param set: store setter.
 * :param get: getter for the same conversation.
 * :param deltas: chunks in arrival order, including their stream indices.
 * :returns: nothing; mutates `blocks` in the store.
 */
function applyLiveDeltas(
  set: Setter,
  get: Getter,
  deltas: NativeTextDelta[],
  accepted?: (blocks: AnyBlock[]) => void,
): void {
  const fold = (s: ChatState) => {
    const changes = new Map<number, TextDone>();
    const byId = transcriptIndex(s.blocks).items;
    const inserted = new Map<string, number>();
    for (const { messageId, delta, index, replayPrefix } of deltas) {
      const itemId = LIVE_ITEM_PREFIX + messageId;
      const at = inserted.get(itemId) ?? byId.get(itemId) ?? -1;
      if (at === -1) {
        const live = s.activeResponse;
        const responseId = live?.state === "streaming" ? live.responseId : itemId;
        const nextAt = s.blocks.length + inserted.size;
        inserted.set(itemId, nextAt);
        changes.set(nextAt, makeLiveTextBlock(itemId, delta, responseId, index));
        continue;
      }
      const existing = changes.get(at) ?? s.blocks[at]!;
      if (existing.type !== "text_done") continue;
      if (
        replayPrefix === undefined &&
        index !== undefined &&
        existing.streamIndex !== undefined &&
        index <= existing.streamIndex
      )
        continue;
      const fullText =
        replayPrefix !== undefined ? replayPrefix + delta : existing.fullText + delta;
      const missedChunk =
        index !== undefined &&
        existing.streamIndex !== undefined &&
        index > existing.streamIndex + 1;
      changes.set(at, {
        ...existing,
        fullText,
        hasCodeBlocks: fullText.includes("```"),
        ...(index !== undefined ? { streamIndex: index } : {}),
        ...(missedChunk ? { previewInterrupted: true } : {}),
        ...(replayPrefix !== undefined ? { previewInterrupted: false } : {}),
      });
    }
    const startupPatch = deltas.some(({ delta }) => delta.length > 0)
      ? {
          mcpStartup: null,
          mcpStartupLaunch: { ...s.mcpStartupLaunch, dismissed: true },
        }
      : {};
    return { changes, inserted, startupPatch };
  };
  const base = get();
  const folded = fold(base);
  accepted?.([...folded.changes.values()]);
  if (
    folded.inserted.size === 0 &&
    set.nativePreviewContent?.({
      base: base.blocks,
      changes: folded.changes,
      pendingUserMessages: base.pendingUserMessages,
      dismissStartup: deltas.some(({ delta }) => delta.length > 0),
    })
  )
    return;
  set((current) => {
    const update =
      current.blocks === base.blocks && current.pendingUserMessages === base.pendingUserMessages
        ? folded
        : fold(current);
    const blocks = current.blocks.slice();
    if (update !== folded) accepted?.([...update.changes.values()]);
    for (const [at, block] of update.changes) blocks[at] = block;
    return { ...update.startupPatch, blocks };
  });
}

/** Append live output to the matching in-progress tool execution. */
function applyLiveToolOutputDelta(set: Setter, callId: string, delta: string): void {
  set((s) => {
    const at = transcriptIndex(s.blocks).tools.get(callId) ?? -1;
    if (at === -1) return {};
    const group = s.blocks[at] as ToolGroup;
    const executions = group.executions.map((execution) =>
      execution.callId === callId
        ? { ...execution, output: (execution.output ?? "") + delta }
        : execution,
    );
    const next = s.blocks.slice();
    next[at] = { ...group, executions };
    return { blocks: next };
  });
}

/**
 * Restore the "mid-turn" signal after a stray `completed` edge.
 *
 * A live delta proves the turn is still going even though something flipped
 * `activeResponse` to `completed` (a stray idle edge, an out-of-order status).
 * Reopen it to streaming and restore `sessionStatus: "running"` so send-gating
 * queues instead of firing into the live turn and the Working indicator returns
 * before the next `running` edge. Local `status` is left alone — it means "this
 * client's send is in flight", which is false for cross-client / TUI turns.
 */
export function reviveStrayCompletedResponse(set: Setter): void {
  set((s) => {
    if (s.activeResponse?.state !== "completed") return {};
    if (isStaleCompletedResponse(s)) return {};
    return {
      activeResponse: { ...s.activeResponse, state: "streaming" },
      sessionStatus: "running",
    };
  });
}

/**
 * Wrap a parsed event stream, diverting terminal-observed live deltas.
 *
 * A `text_delta` carrying a `messageId` is native live streaming:
 * it is folded into its provisional preview block in `blocks` (see
 * `applyLiveDeltas`) and NOT yielded downstream, because the `BlockStream`
 * reducer's response-scoped text path would otherwise emit a stray bubble
 * (these deltas carry no response id and their authoritative text arrives
 * as a separate committed item). Every other event passes through
 * untouched.
 *
 * :param events: upstream parsed events (already session-tapped).
 * :param id: the conversation this pump is bound to; a late delta from a
 *     switched-away stream is dropped rather than mutating state.
 * :param ignored: message ids suppressed because their scheduled-wake
 *     deltas arrived before the new turn was named.
 * :param set: store setter.
 * :param get: store getter.
 * :param queueText: buffers native text on this pump's frame scheduler.
 * :returns: events with native live deltas removed.
 */
async function* tapLiveDeltas(
  events: AsyncIterable<StreamEvent>,
  id: string,
  ignored: Set<string>,
  set: Setter,
  get: Getter,
  queueText: (delta: NativeTextDelta) => void,
): AsyncIterable<StreamEvent> {
  for await (const ev of events) {
    if (ev.type === "session_status" && (ev.status === "idle" || ev.status === "waiting")) {
      const active = get().activeResponse;
      if (active?.state === "completed")
        scheduleCompletionRecovery(id, active.responseId, set, get, ignored);
    }

    if (ev.type === "text_delta" && ev.messageId !== undefined) {
      if (!isConversationDisposed(id) && !ignored.has(ev.messageId)) {
        // An unnamed scheduled wake must not preview into a completed turn.
        // A running snapshot proves work resumed even if the restarted server
        // lost its active response id; its preview gets a synthetic bubble.
        if (isStaleCompletedResponse(get()) && get().sessionStatus !== "running") {
          ignored.add(ev.messageId);
          continue;
        }
        queueText({ ...ev, messageId: ev.messageId });
      }
      continue;
    }
    if (ev.type === "tool_output_delta") {
      if (!isConversationDisposed(id) && !isStaleCompletedResponse(get())) {
        reviveStrayCompletedResponse(set);
        applyLiveToolOutputDelta(set, ev.callId, ev.delta);
      }
      continue;
    }
    if (
      (ev.type === "text_delta" || ev.type === "reasoning_delta") &&
      !isConversationDisposed(id)
    ) {
      reviveStrayCompletedResponse(set);
    }
    yield ev;
  }
}

/**
 * Attribute the trailing run of turn-id-less blocks to a just-started turn.
 *
 * A native harness sends no `response.created`, and codex opens its
 * reasoning block a couple of seconds BEFORE the `running` status edge
 * that carries the turn id — so those blocks are stamped with an empty
 * id. `walkBubbles` groups by response id, so they render as a bubble of
 * their own next to the turn's committed items instead of inside it.
 * Only the trailing empty-id run is adopted, so nothing older moves.
 *
 * @returns the rewritten blocks, or `null` when nothing needed adopting.
 */
export function adoptTrailingUnattributedBlocks(
  blocks: AnyBlock[],
  responseId: string,
): AnyBlock[] | null {
  let start = blocks.length;
  while (start > 0 && blocks[start - 1]!.ctx.responseId === "") start -= 1;
  if (start === blocks.length) return null;
  const next = blocks.slice();
  for (let i = start; i < next.length; i += 1) {
    const b = next[i]!;
    next[i] = { ...b, ctx: { ...b.ctx, responseId } };
  }
  return next;
}

/**
 * Assign visible "Compacting…" spinners to the starting turn, because
 * compaction progress can arrive before the turn that compacts is dispatched.
 *
 * @returns the rewritten blocks, or `null` when nothing needed adopting.
 */
export function adoptCompactionSpinners(blocks: AnyBlock[], responseId: string): AnyBlock[] | null {
  const foreign = (b: AnyBlock) =>
    b.type === "compaction_loading" && b.ctx.responseId !== responseId;
  if (!blocks.some(foreign)) return null;
  return blocks.map((b) => (foreign(b) ? { ...b, ctx: { ...b.ctx, responseId } } : b));
}

/** Remove every "Compacting…" spinner; returns `blocks` itself when there is none. */
function withoutCompactionSpinners(blocks: AnyBlock[]): AnyBlock[] {
  return blocks.some((b) => b.type === "compaction_loading")
    ? blocks.filter((b) => b.type !== "compaction_loading")
    : blocks;
}

/**
 * Remove "Compacting…" spinners owned by the just-settled turn; a lost
 * compaction terminal is not replayed.
 *
 * @returns the remaining blocks, or `null` when the turn owned no spinner.
 */
export function withoutSettledCompactionSpinners(
  blocks: AnyBlock[],
  responseId: string,
): AnyBlock[] | null {
  const owned = (b: AnyBlock) => b.type === "compaction_loading" && b.ctx.responseId === responseId;
  if (!blocks.some(owned)) return null;
  return blocks.filter((b) => !owned(b));
}

/**
 * Apply the turn transition a status snapshot makes to the "Compacting…"
 * spinners, as the live edge it stands in for would: settling the open turn
 * retires its spinners, and revealing a newly running turn hands them to it.
 *
 * @param before The conversation's `activeResponse` before the snapshot.
 * @param after The snapshot patch's `activeResponse`; `undefined` when the
 *   snapshot left it unchanged.
 * @returns the rewritten blocks, or `null` when nothing changes.
 */
function snapshotCompactionSpinners(
  blocks: AnyBlock[],
  before: ActiveResponse | null,
  after: ActiveResponse | null | undefined,
): AnyBlock[] | null {
  if (after == null) return null;
  if (after.state === "streaming") {
    return after.responseId !== before?.responseId
      ? adoptCompactionSpinners(blocks, after.responseId)
      : null;
  }
  return before?.state === "streaming"
    ? withoutSettledCompactionSpinners(blocks, before.responseId)
    : null;
}

// How long after a terminal edge a delta still belongs to the finished
// turn. A scheduled wake (cron / wakeup fires at 60s minimum) streams
// its FIRST deltas ahead of the transcript batch that names the new
// turn; attributing those to the previous turn popped its "Worked for"
// fold open at the start of every /loop iteration.
const REVIVE_WINDOW_MS = 15_000;

/**
 * Whether the finished turn is too old for a delta to plausibly belong
 * to it — such deltas open the NEXT turn (a scheduled wake).
 */
export function isStaleCompletedResponse(s: { activeResponse: ActiveResponse | null }): boolean {
  return (
    s.activeResponse?.state === "completed" &&
    s.activeResponse.completedAt !== undefined &&
    Date.now() - s.activeResponse.completedAt > REVIVE_WINDOW_MS
  );
}

/**
 * Flip an auto-resolved ApprovalCard back to answerable, in place.
 *
 * Used when the server re-publishes `response.elicitation_request` for
 * an id whose card was already flipped to "Resolved elsewhere" (the
 * deferred clear after a severed harness wait fired before the retry
 * re-parked) — the re-publish proves the prompt is parked again and
 * still waiting for a verdict. Only an `auto_resolved` card is
 * revived: a card carrying a real user verdict means an answer is
 * already in flight, and `submitApproval` owns rolling that back if
 * its POST fails.
 */
function revivePendingElicitationBlock(
  set: Setter,
  elicitationId: string,
  incoming?: ElicitationBlock,
): void {
  set((s) => {
    const idx = s.blocks.findIndex(
      (b) => b.type === "elicitation" && b.elicitationId === elicitationId,
    );
    if (idx === -1) return {};
    const target = s.blocks[idx] as ElicitationBlock;
    if (target.nativeDeliveryResolved) return {};
    if (incoming?.runnerDelivery) {
      if (
        target.runnerDelivery?.attempt_id === incoming.runnerDelivery.attempt_id &&
        target.status === "responded"
      )
        return {};
      const updated = { ...incoming, ctx: target.ctx };
      return { blocks: [...s.blocks.slice(0, idx), updated, ...s.blocks.slice(idx + 1)] };
    }
    if (incoming?.nativeDelivery) {
      if (target.status === "responded" && target.response?.action !== "auto_resolved") return {};
      const updated = { ...incoming, ctx: target.ctx };
      return { blocks: [...s.blocks.slice(0, idx), updated, ...s.blocks.slice(idx + 1)] };
    }
    // A live re-offer also supersedes an older empty snapshot still in flight.
    if (
      incoming &&
      isCodexElicitation(target) &&
      ((target.status === "pending" && !target.response) ||
        target.response?.reason === "unavailable")
    )
      return { blocks: s.blocks.with(idx, { ...incoming, ctx: target.ctx }) };
    if (target.status !== "responded" || target.response?.action !== "auto_resolved") return {};
    const updated: ElicitationBlock = { ...target, status: "pending", response: null };
    return { blocks: [...s.blocks.slice(0, idx), updated, ...s.blocks.slice(idx + 1)] };
  });
}

// agent_run / tool_call / create_session telemetry is emitted from this pump's
// live reduce-loop (see `onResponseStart` / `onResponseEnd` / `onLiveBlock` in
// `interactionTelemetry.ts`) — the one place each stream frame is seen once,
// live, in order. Create sites call `markSessionCreated`. `approval` above stays
// a direct emit — it has no stream lifecycle.

function recordStreamReceipt(id: string, replay: SynchronizationAttempt, event: StreamEvent): void {
  recordConvergence("received", {
    conversationId: id,
    ...replay.receivedIdentity(event),
    revision: event.changeRevision,
    itemId: typeof event.committedItem?.id === "string" ? event.committedItem.id : undefined,
    position: itemPosition(event.committedItem?.position ?? event.position),
    kind:
      event.type === "session_sync"
        ? "sync"
        : event.type === "session_heartbeat"
          ? "heartbeat"
          : event.committedItem
            ? "item"
            : event.type === "text_delta"
              ? "delta"
              : "state",
    ...(event.type === "session_sync" || event.type === "session_heartbeat"
      ? { position: event.lastPosition, revision: event.itemRevision }
      : {}),
  });
}

const failedReferenceReads = new WeakMap<AbortController, { digest: string; attempts: number }>();

export async function pumpStreamEvents(
  id: string,
  body: ReadableStream<Uint8Array | StreamEvent>,
  controller: AbortController,
  set: Setter,
  get: Getter,
  scheduler: FrameScheduler = createRafScheduler(),
  ignoredMessages: Set<string> = new Set<string>(),
  requestResume?: (retry?: boolean) => void,
  nativeReplayPrefixes: ReadonlyMap<string, string> = new Map(),
  onSyncComplete?: () => void,
  expectsInitialSync = false,
  structured = false,
  synchronization?: SynchronizationAttempt,
): Promise<StreamEndReason> {
  const stream = new BlockStream();
  const sseResult: SseStreamResult = { sawDone: false };
  const binding = get().abortController;
  const cursorScope = transcriptCursorScope(id);
  const readerScope = transcriptReaderScope();
  const replay =
    synchronization ??
    conversationSynchronization(binding ?? controller).begin(
      expectsInitialSync,
      (retry, reason) => {
        recordConvergence("recovery", { conversationId: id, ...replay.identity, reason });
        requestResume?.(retry);
      },
    );
  const bodyController = new AbortController();
  const bodySignal = AbortSignal.any([controller.signal, bodyController.signal]);
  const scanSavedBodies = deferredToolOutputs(
    id,
    bodySignal,
    () => get().blocks,
    () =>
      !bodySignal.aborted &&
      replay.current &&
      get().abortController === binding &&
      transcriptCursorScope(id) === cursorScope &&
      !isConversationDisposed(id),
    (ref, output, verified) => {
      set((state) => {
        const at = transcriptIndex(state.blocks).items.get(ref.itemId);
        if (at === undefined) return {};
        const block = state.blocks[at];
        if (block.type !== "tool_result" || block[savedToolBody] !== ref) return {};
        const blocks = state.blocks.slice();
        blocks[at] = { ...block, output, [savedToolBody]: verified ? undefined : ref };
        return { blocks };
      });
    },
  );
  scanSavedBodies();
  const rawEvents = (async function* () {
    const source = structured
      ? readTranscriptEvents(body as ReadableStream<StreamEvent>)
      : parseSseStream(body as ReadableStream<Uint8Array>, sseResult);
    for await (const received of source) {
      // Materialize before parsing any later event or accepting its checkpoint.
      if (controller.signal.aborted || !replay.current) return;
      let event: StreamEvent = received;
      if (received.type === "session_item_reference") {
        event =
          referencedOutputHeader(received) ??
          (await readReferencedEvent(id, received, controller.signal));
        const owner = binding ?? controller;
        if (event.type === "session_transport_error" && isRetryableTranscriptError(event.code)) {
          const previous = failedReferenceReads.get(owner);
          const attempts = previous?.digest === received.sha256 ? previous.attempts + 1 : 1;
          failedReferenceReads.set(owner, { digest: received.sha256, attempts });
          if (attempts >= 3)
            event = { type: "session_transport_error", code: "saved_item_unavailable" };
        } else if (failedReferenceReads.get(owner)?.digest === received.sha256) {
          failedReferenceReads.delete(owner);
        }
      }
      if (
        controller.signal.aborted ||
        !replay.current ||
        isConversationDisposed(id) ||
        get().abortController !== binding ||
        transcriptCursorScope(id) !== cursorScope
      )
        return;
      if (!structured) recordStreamReceipt(id, replay, event);
      const previousItemBlocks =
        event.type === "session_item_updated" && !replay.stages(event)
          ? new Set(get().blocks.filter((block) => block.ctx.itemId === event.item.id))
          : undefined;
      yield event;
      if (event.type === "session_transport_error") return;
      if (
        received.type === "session_item_reference" ||
        (event.type === "session_sync" && event.phase === "complete")
      )
        scanSavedBodies();
      // The event iterator resumes only after its consumer has processed this row.
      const revision = received.changeRevision;
      const position = itemPosition(event.position ?? event.committedItem?.position);
      if (
        revision !== undefined &&
        position !== undefined &&
        replay.current &&
        get().abortController === binding &&
        transcriptCursorScope(id) === cursorScope
      ) {
        flush();
        const itemId =
          event.committedItem?.id ??
          (event.type === "session_item_updated" ? event.item.id : undefined);
        if (typeof itemId === "string") {
          const blocks = get().blocks;
          const index = transcriptIndex(blocks).items.get(itemId);
          if (index !== undefined) {
            stampConvergenceBlocks([blocks[index]!], { ...replay.identity, revision });
            recordConvergence("accepted", {
              conversationId: id,
              ...replay.identity,
              kind: "item",
              itemId,
              position,
              revision,
            });
          }
        }
        const cursor = replay.appliedChange(revision, position);
        if (cursor) set({ transcriptCheckpoint: { scope: cursorScope, cursor } });
      }
      if (
        event.type === "session_item_updated" &&
        previousItemBlocks !== undefined &&
        typeof event.item.id === "string" &&
        replay.current &&
        hasCommittedItem(get().blocks, event.item.id)
      ) {
        const updated = get().blocks.filter(
          (block) => block.ctx.itemId === event.item.id && !previousItemBlocks?.has(block),
        );
        if (updated.length) {
          stampConvergenceBlocks(updated, {
            ...replay.identity,
            revision: received.changeRevision,
          });
          recordConvergence("accepted", {
            conversationId: id,
            ...replay.identity,
            kind: "item",
            itemId: event.item.id,
            position: itemPosition(event.item.position),
          });
        }
      }
    }
  })();
  // Blocks awaiting their coalesced flush; `seenItemIds` dedupes against
  // both committed and still-buffered blocks. Lives for the whole stream
  // (one SSE connection); bounded by item count like `blocks` itself.
  const buffer: AnyBlock[] = [];
  const liveTextBuffer: NativeTextDelta[] = [];
  const seenItemIds = new Set<string>();
  const nativeMessagesSeen = new Set<string>();
  const flushLiveText = () => {
    if (liveTextBuffer.length === 0) return;
    // Snapshot reconciliation can finalize a message while its frame waits.
    const deltas = liveTextBuffer
      .splice(0)
      .filter((delta) => !ignoredMessages.has(delta.messageId));
    if (deltas.length && !controller.signal.aborted && !isConversationDisposed(id)) {
      applyLiveDeltas(set, get, deltas, (blocks) =>
        stampConvergenceBlocks(blocks, replay.identity),
      );
      for (const delta of deltas)
        recordConvergence("accepted", {
          conversationId: id,
          ...replay.identity,
          kind: "delta",
          itemId: LIVE_ITEM_PREFIX + delta.messageId,
        });
    }
  };
  // Tap the raw event stream for `session.*` side effects (sessionStatus,
  // pending-message promotion, interrupted decoration) before handing it
  // to the BlockStream reducer. The reducer is intentionally pure
  // (block factory) — session-scoped state lives on the store, not in
  // the reducer's internal state. See migration plan §5.3.
  // Ignore the rest of messages whose previews are stale or already replaced
  // by authoritative items, so late transport delivery cannot recreate them.
  const events = tapLiveDeltas(
    tapSessionEvents(
      rawEvents,
      id,
      (event) => {
        // A fast native approval can resolve in the few milliseconds between
        // the reducer yielding its card and the next animation-frame flush.
        // `handleSessionEvent` can only update committed blocks, so settle the
        // buffered copy here instead of dropping that resolved edge.
        const at = buffer.findIndex(
          (block) =>
            block.type === "elicitation" &&
            block.elicitationId === event.elicitationId &&
            (block.status === "pending" || canSettleQuestion(block, event)),
        );
        if (at === -1) return;
        const target = buffer[at] as ElicitationBlock;
        buffer[at] = {
          ...target,
          status: "responded",
          response: {
            action: event.action ?? "auto_resolved",
            ...(event.reason && { reason: event.reason }),
          },
        };
      },
      (event) => {
        // Historical reset rows are staged once, never sent through live upserts.
        if (replay.stages(event)) {
          replay.accept(event, get().blocks);
          return false;
        }
        if (
          (event.type === "message_done" && event.phase === "final_answer") ||
          (event.type === "session_status" &&
            event.status === "running" &&
            get().activeResponse?.state === "completed" &&
            (!event.responseId || event.responseId === get().activeResponse?.responseId))
        ) {
          scheduleTurnStatusCheck(id);
        }
        if (event.type === "session_heartbeat") replay.heartbeat(event);
        if (event.type === "session_transport_error") {
          if (isRetryableTranscriptError(event.code)) replay.recover(true, "transport");
          else {
            failUnavailableStream(
              set,
              `transcript unavailable (${event.code})`,
              event.code === "stream_event_too_large"
                ? "A saved item is too large for live updates. Choose Export from Conversation actions to read its full contents."
                : ["invalid_item_reference", "saved_item_unavailable"].includes(event.code)
                  ? "A saved item could not be verified. Reopen this conversation to retry, or use Export from Conversation actions."
                  : undefined,
            );
            set({ status: "idle" });
            sseResult.sawDone = true;
          }
        }
        // Native previews must land before the next event can replace them
        // or change their turn attribution, approval state or terminal state.
        if (event.type !== "text_delta" || event.messageId === undefined) flushLiveText();
        const completedPreview =
          event.type === "message_done"
            ? event.messageId
            : event.type === "session_item_updated" &&
                event.item.type === "message" &&
                event.item.role === "assistant"
              ? event.item.stream_message_id
              : undefined;
        if (typeof completedPreview === "string" && completedPreview) {
          ignoredMessages.add(completedPreview);
          const previewId = LIVE_ITEM_PREFIX + completedPreview;
          if (transcriptIndex(get().blocks).items.has(previewId)) {
            set((state) => ({
              blocks: state.blocks.filter((block) => block.ctx.itemId !== previewId),
            }));
            paintedFirstContent = false;
          }
        }
        if (event.type === "session_sync") flush();
        if (
          event.committedItem &&
          event.type !== "session_item_updated" &&
          typeof event.committedItem.id === "string" &&
          hasCommittedItem(get().blocks, event.committedItem.id)
        ) {
          flush();
          handleSessionEvent({ type: "session_item_updated", item: event.committedItem }, id);
        }
        const rebuilt = replay.accept(event, get().blocks);
        if (event.type === "session_sync" && event.phase === "complete") {
          if (!replay.checkpointAccepted) {
            return false;
          }
        }
        if (rebuilt && event.type === "session_sync") {
          const previous = new Set(get().blocks);
          for (const block of get().blocks) {
            if (
              isLiveProvisionalBlock(block) &&
              block.ctx.itemId &&
              !transcriptIndex(rebuilt).items.has(block.ctx.itemId)
            )
              ignoreLivePreview(block, ignoredMessages);
          }
          set((state) => {
            const reconciled = reconcileExactPendingInputs(
              reconcileRecoveredQuestions(rebuilt, id),
              state,
            );
            const { blocks } = reconciled;
            stampConvergenceBlocks(
              blocks.filter((block) => !previous.has(block)),
              replay.identity,
            );
            return {
              ...reconciled,
              ...canonicalHistoryWindow(state, event, blocks),
              historyWindowRestorePosition: null,
              historyGeneration: state.historyGeneration + 1,
              loadingMoreHistory: false,
            };
          });
        } else if (
          event.type === "session_sync" &&
          event.phase === "complete" &&
          replay.checkpointAccepted &&
          event.windowStartPosition !== undefined
        ) {
          set((state) => canonicalHistoryWindow(state, event, state.blocks));
        }
        if (
          event.type === "session_sync" &&
          event.phase === "complete" &&
          replay.checkpointAccepted
        ) {
          set({
            loadingConversation: false,
            transcriptCheckpoint: {
              scope: cursorScope,
              cursor: conversationSynchronization(get().abortController ?? controller).cursor!,
            },
          });
          const committed = get();
          void reconcileHeldQueue(id, committed.blocks);
          recordConvergence("accepted", {
            conversationId: id,
            ...replay.identity,
            kind: "sync",
            position: event.lastPosition,
            revision: event.itemRevision,
          });
          for (const block of committed.blocks) {
            if (
              block.ctx.itemId &&
              itemPosition(block.ctx.position) !== undefined &&
              block.ctx.position! <= event.lastPosition &&
              (event.windowStartPosition === undefined ||
                block.ctx.position! >= event.windowStartPosition)
            )
              recordConvergence("accepted", {
                conversationId: id,
                ...replay.identity,
                kind: "item",
                itemId: block.ctx.itemId,
                position: block.ctx.position,
              });
          }
          if (committed.historyWindowStartPosition !== null)
            recordTranscriptLoadedRange(
              id,
              committed.historyWindowStartPosition,
              committed.oldestItemId,
              readerScope,
            );
          onSyncComplete?.();
        }
        // Commit what the stream emitted before a turn edge applies, so the
        // edge's adoption and cleanup (e.g. of a "Compacting…" spinner) see it.
        if (
          event.type === "session_status" ||
          event.type === "session_interrupted" ||
          event.type === "session_item_updated"
        )
          flush();
        return true;
      },
    ),
    id,
    ignoredMessages,
    set,
    get,
    (delta) => {
      if (controller.signal.aborted) return;
      let pendingDelta = delta;
      if (!nativeMessagesSeen.has(delta.messageId)) {
        nativeMessagesSeen.add(delta.messageId);
        const itemId = LIVE_ITEM_PREFIX + delta.messageId;
        const existing = get().blocks[transcriptIndex(get().blocks).items.get(itemId) ?? -1];
        const prefix = nativeReplayPrefixes.get(itemId);
        if (prefix !== undefined) pendingDelta = { ...delta, replayPrefix: prefix };
        else if (existing?.type === "text_done" && delta.delta.startsWith(existing.fullText))
          pendingDelta = { ...delta, replayPrefix: "" };
      }
      // Preserve block arrival order when native text follows reducer output.
      if (buffer.length) flush();
      liveTextBuffer.push(pendingDelta);
      const firstChunk = !transcriptIndex(get().blocks).items.has(
        LIVE_ITEM_PREFIX + delta.messageId,
      );
      if (firstChunk || delta.final) flush();
      else scheduler.schedule(() => flush());
    },
  );
  // First content block of each response flushes synchronously (snappy
  // first-token paint); the rest batch.
  let paintedFirstContent = false;

  // Drain the buffer (+ optional trailing block) into one `blocks` append,
  // applying any sidecar state in the same commit. No-ops if switched away.
  function flush(trailing?: AnyBlock, extra?: Partial<ChatState>): void {
    scheduler.cancel();
    flushLiveText();
    if (isConversationDisposed(id)) {
      buffer.length = 0;
      return;
    }
    const batch = trailing !== undefined ? [...buffer, trailing] : [...buffer];
    buffer.length = 0;
    if (batch.length === 0) {
      if (extra !== undefined) set(extra);
      return;
    }
    set((s) => {
      // Re-check itemIds at commit time: a snapshot merge can insert an
      // item while it sits in this buffer (merges read only state.blocks),
      // and appending the buffered copy would double-render it. ItemId-less
      // blocks skip the check, so pure token batches stay cheap.
      let fresh = batch;
      if (batch.some((b) => b.ctx.itemId)) {
        const committed = new Set(
          s.blocks.map((b) => b.ctx.itemId).filter((iid): iid is string => Boolean(iid)),
        );
        fresh = batch.filter((b) => !b.ctx.itemId || !committed.has(b.ctx.itemId));
      }
      // Same commit-time recheck for elicitations, keyed by
      // elicitationId: the reconnect reconcile can append the
      // snapshot's copy of a prompt while the live block sits in this
      // buffer.
      if (fresh.some((b) => b.type === "elicitation")) {
        const committedElicitations = new Set(
          s.blocks
            .filter((b): b is ElicitationBlock => b.type === "elicitation")
            .map((b) => b.elicitationId),
        );
        fresh = fresh.filter(
          (b) =>
            b.type !== "elicitation" ||
            b.phase === "question_receipt" ||
            !committedElicitations.has(b.elicitationId),
        );
      }
      if (fresh.length === 0) return extra ?? {};
      stampConvergenceBlocks(fresh, replay.identity);
      for (const block of fresh)
        recordConvergence("accepted", {
          conversationId: id,
          ...replay.identity,
          kind: "item",
          itemId: block.ctx.itemId ?? undefined,
          position: block.ctx.position,
        });
      // Only newly accepted text counts, not snapshot hydration or duplicates.
      const hasAssistantText = fresh.some((b) =>
        b.type === "text_chunk"
          ? b.text.length > 0
          : b.type === "text_done" && b.fullText.length > 0,
      );
      return {
        ...(extra ?? {}),
        ...(hasAssistantText
          ? {
              mcpStartup: null,
              mcpStartupLaunch: { ...s.mcpStartupLaunch, dismissed: true },
            }
          : {}),
        blocks: fresh.some(
          (b) =>
            (b.type === "elicitation" && b.phase === "question_receipt") ||
            (b.type === "user_message" && b.communication?.kind === "system"),
        )
          ? reconcileQuestionBatches([...s.blocks, ...fresh], id)
          : [...s.blocks, ...fresh],
      };
    });
  }

  try {
    for await (const block of stream.reduce(events)) {
      if (controller.signal.aborted) return "aborted";
      if (isConversationDisposed(id)) return "switched";

      if (block.type === "response_start") {
        if (isSteerWrapper(get(), block.responseId)) {
          flush(block);
          continue;
        }
        if (!get().isNativeTerminalSession) selectedQueueTurn(id, block.responseId);
        // New response: force-flush whatever is buffered, then land the
        // marker + lifecycle in one commit. Reset the first-paint latch.
        paintedFirstContent = false;
        // agent_run start. This is the live turn edge — a revive reopens the
        // turn via `set()` and emits no `response_start`, so it never double-opens.
        onResponseStart(id, block.responseId);
        flush(block, {
          activeResponse: { responseId: block.responseId, state: "streaming", error: null },
          status: "streaming",
        });
        const adopted = adoptCompactionSpinners(get().blocks, block.responseId);
        if (adopted !== null) set({ blocks: adopted });
        continue;
      }

      // Stream → snapshot dedup: skip if this itemId is already committed
      // or sitting unflushed in the buffer, so the renderer sees one copy.
      if (block.ctx.itemId) {
        if (
          seenItemIds.has(block.ctx.itemId) ||
          get().blocks.some((b) => b.ctx.itemId === block.ctx.itemId)
        ) {
          // The stored row was loaded before its live edge: only the spinner is left to end.
          if (block.type === "compaction") {
            flush();
            set((s) => ({ blocks: withoutCompactionSpinners(s.blocks) }));
          }
          continue;
        }
        seenItemIds.add(block.ctx.itemId);
      }

      // Elicitations are keyed by elicitationId, never itemId (they are
      // not persisted items), so the dedupe above can't see them. The
      // server re-publishes the same id whenever a severed harness wait
      // re-parks (hook retries reuse their id), so an already-rendered
      // id must not append a second card: a pending card (or one
      // carrying an in-flight user verdict) stays untouched, and a card
      // the deferred clear flipped to "Resolved elsewhere" is revived
      // to answerable in place.
      if (block.type === "elicitation" && block.phase !== "question_receipt") {
        const eid = block.elicitationId;
        const buffered = buffer.findIndex(
          (b) => b.type === "elicitation" && b.elicitationId === eid,
        );
        if (buffered !== -1) {
          if (block.nativeDelivery || block.runnerDelivery)
            buffer[buffered] = { ...block, ctx: buffer[buffered].ctx };
          continue;
        }
        if (get().blocks.some((b) => b.type === "elicitation" && b.elicitationId === eid)) {
          revivePendingElicitationBlock(set, eid, block);
          continue;
        }
      }

      if (block.type === "text_done" && block.ctx.itemId && !isLiveProvisionalBlock(block)) {
        // A persisted assistant message whose text already streamed
        // id-less this response. The relay publishes each flushed text
        // segment as `output_item.done` so clients learn its
        // store-assigned id (see `_flush_relay_text`), but by the time
        // it arrives a tool call / reasoning section has usually closed
        // the streamed text — the reducer's open-section dedupe can't
        // catch it and emits this block as a fresh copy. Stamp the id
        // onto the already-streamed `text_done` IN PLACE instead of
        // appending: the live view keeps one copy in its streamed
        // position (above the tool call), and reconnect reconciliation
        // (itemId-keyed) sees the persisted item as already rendered.
        // FIFO (findIndex): the relay flushes segments in order, so the
        // first unstamped match is the one this item persisted.
        const itemId = block.ctx.itemId;
        const matchesStreamed = (b: AnyBlock): b is TextDone =>
          b.type === "text_done" &&
          !b.ctx.itemId &&
          b.ctx.responseId === block.ctx.responseId &&
          b.fullText === block.fullText;
        const bufferAt = buffer.findIndex(matchesStreamed);
        if (bufferAt !== -1) {
          const streamed = buffer[bufferAt] as TextDone;
          buffer[bufferAt] = {
            ...streamed,
            ...block,
            ctx: { ...streamed.ctx, ...block.ctx, itemId },
          };
          continue;
        }
        if (get().blocks.some(matchesStreamed)) {
          // Commit buffered blocks first so the stamp lands on the same
          // ordering the user is looking at.
          flush();
          set((s) => {
            const at = s.blocks.findIndex(matchesStreamed);
            if (at === -1) return {};
            const streamed = s.blocks[at]!;
            if (!matchesStreamed(streamed)) return {};
            const next = s.blocks.slice();
            next[at] = { ...streamed, ...block, ctx: { ...streamed.ctx, ...block.ctx, itemId } };
            return { blocks: next };
          });
          continue;
        }
        // No streamed copy to stamp (e.g. a non-streamed message):
        // fall through and append as a normal block.
      }

      if (block.type === "response_end") {
        // Force-flush buffer + marker before the terminal side effects so
        // the bubble's final content commits with its lifecycle transition.
        flush(block);
        // Ignore a terminal for a response that is NOT the currently-active
        // one. A native-terminal harness (e.g. hermes-native) can emit an
        // empty runner wrapper response that completes AFTER the forwarder's
        // per-turn id has already taken over `activeResponse`; applying this
        // stale terminal would downgrade the live turn to "completed" (its
        // tool cards stop streaming), flip the session to idle, and prune the
        // in-flight preview — the first-turn "no spinner" bug. On a matching
        // (or absent) active response this is the normal terminal path.
        const active = get().activeResponse;
        const endedId = block.response?.id || block.ctx?.responseId || "";
        if (active !== null && active.responseId !== endedId) {
          continue;
        }
        if (!get().isNativeTerminalSession) selectedQueueTurn(id, endedId, true);
        // A terminal for an already-settled (or stopped) turn must not take a
        // spinner published after it (an idle `/compact` is stamped with it).
        const settlesTurn = endedId !== "" && (active === null || active.state === "streaming");
        // If the active response was already marked cancelled by an
        // earlier `session.interrupted`, keep that. Session events
        // are the authoritative source for user-initiated terminals.
        if (active?.state !== "cancelled") {
          const errorMsg = block.response?.error?.message ?? null;
          finalizeActive(set, block.status as ActiveResponse["state"], errorMsg);
        }
        // agent_run complete + create_session settle. Read the finalized state so
        // a `session.interrupted` cancelled (kept above) wins over block.status.
        onResponseEnd(id, endedId, get().activeResponse?.state ?? block.status);
        // Successful completion retains unmatched previews until saved replacements arrive.
        const completed = get().activeResponse?.state === "completed";
        if (!completed) {
          get().blocks.forEach((candidate) => ignoreLivePreview(candidate, ignoredMessages));
        }
        set((s) => {
          const blocks = completed ? s.blocks : s.blocks.filter((b) => !isLiveProvisionalBlock(b));
          return {
            status: "idle",
            blocks:
              (settlesTurn ? withoutSettledCompactionSpinners(blocks, endedId) : null) ?? blocks,
          };
        });
        if (get().sessionStatus === "running") scheduleTurnStatusCheck(id);
        if (completed) scheduleCompletionRecovery(id, endedId, set, get, ignoredMessages);
        const convId = get().conversationId;
        if (convId) {
          queryClient?.invalidateQueries({ queryKey: sessionItemsQueryKey(convId) });
          // No terminals invalidation: the list is SSE-sourced (see
          // useTerminals). Its query has only an empty seed queryFn, so
          // invalidating would refetch [] and wipe the live list. The
          // session.resource.{created,deleted} deltas already keep it
          // fresh during the turn, and snapshot-on-connect re-seeds it
          // on reconnect.
        }
        continue;
      }

      // tool_call boundaries + create_session first-activity, from live blocks.
      // Only fresh (non-deduped) blocks reach here, so each is observed once;
      // history hydration takes the `reduceSync` path and never runs this loop.
      onLiveBlock(id, block);
      buffer.push(block);
      if (!paintedFirstContent) {
        // First content of the response — paint it immediately so the
        // user sees the first token without waiting a frame.
        paintedFirstContent = true;
        flush();
      } else {
        scheduler.schedule(() => flush());
      }
    }
    // The byte stream ended. Commit the buffered tail before `finally`
    // clears it, so trailing tokens aren't lost (no-op after a normal
    // `response_end`, which already drained the buffer). Whether this was
    // a deliberate server close (`[DONE]`) or a transport drop without it
    // (idle proxy disconnect / the Apps ~5-min cap) decides reconnection.
    flush();
    if (controller.signal.aborted) return "aborted";
    if (isConversationDisposed(id)) return "switched";
    return sseResult.sawDone ? "server_closed" : "dropped";
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") return "aborted";
    if (isConversationDisposed(id)) return "switched";
    // A reader/parse error (e.g. net::ERR_HTTP2_PROTOCOL_ERROR from the
    // ingress resetting the stream). Commit the tail and report a drop;
    // the reconnect loop re-subscribes rather than marking the turn
    // failed, so a routine recycle stays invisible.
    flush();
    return "dropped";
  } finally {
    bodyController.abort();
    replay.stop();
    // Drop any pending frame + its buffered blocks so a queued flush
    // can't apply this stream's blocks after switchTo bound another.
    // `abortController` lifecycle is owned by `startStreamPump`'s loop,
    // not here — it must survive across reconnect attempts.
    scheduler.cancel();
    buffer.length = 0;
    liveTextBuffer.length = 0;
  }
}

function isHumanAuthoredInput(event: SessionInputConsumedEvent): boolean {
  return !readMessageCommunication(event.data.communication) && event.data.user_authored === true;
}

function isMetaInput(event: SessionInputConsumedEvent): boolean {
  return event.isMeta === true || event.data.is_meta === true;
}

/**
 * Extract a typed `MessageContentBlock[]` from a cross-client
 * `session.input.consumed` event whose payload is a user message.
 * Returns `null` if the event does not describe a user message.
 */
function userContentFromEvent(event: SessionInputConsumedEvent): MessageContentBlock[] | null {
  if (event.itemType !== "message") return null;
  if (event.data.role !== "user") return null;
  const raw = event.data.content;
  if (!Array.isArray(raw)) return null;
  const content = raw.filter(
    (b): b is MessageContentBlock =>
      typeof b === "object" &&
      b !== null &&
      "type" in b &&
      (b.type === "input_text" || b.type === "input_image" || b.type === "input_file"),
  );
  // A Claude background-task wake is hidden context (`is_meta`) that still
  // has to start a new turn on screen: render it as a system marker. Every
  // other meta message (injected skill text) stays hidden.
  const marker = isMetaInput(event) ? taskNotificationMarkerContent(content) : null;
  if (marker !== null) return marker;
  if (isMetaInput(event)) return null;
  return content;
}

export function hasCommittedItem(blocks: AnyBlock[], itemId: string): boolean {
  return itemId !== "" && transcriptIndex(blocks).items.has(itemId);
}

/**
 * Whether a committed item proves a failed send was delivered.
 *
 * The item under the send's stable id must be in `blocks`, and the server must
 * not have refused the send: a refused message is persisted too, so its
 * presence in the transcript says nothing about the runner having taken it
 * (see `retractDeliveredSendDraft`). Nor is an unsettled draft proven: the item
 * it sees may predate the verdict (see `failedSendDraft.unsettled`).
 *
 * @param blocks - The conversation's rendered blocks.
 * @param draft - The failed send's stable id and what is known of its fate.
 * @returns `true` when restoring the draft would prime a duplicate send.
 */
export function committedItemProvesDelivery(
  blocks: AnyBlock[],
  draft: { stableId?: string; serverRefused?: boolean; unsettled?: boolean },
): boolean {
  return (
    draft.stableId !== undefined &&
    draft.serverRefused !== true &&
    draft.unsettled !== true &&
    hasCommittedItem(blocks, draft.stableId)
  );
}

/**
 * Whether a resend matches the restored failed-send draft exactly.
 *
 * Only then may it reuse the draft's stable id: the server dedupes a repeated
 * id to the item already persisted, so changed text, reply metadata or
 * attachments must go out under a fresh id.
 *
 * @param restored - The restored draft being tracked, if any.
 * @param stableId - The retry id about to be reused.
 * @param text - Outgoing text.
 * @param files - Outgoing attachments.
 * @param replyDraft - Outgoing reply metadata.
 * @returns `true` when nothing differs, or when no draft is tracked for the id.
 */
export function restoredSendDraftUnchanged(
  restored: ConversationState["restoredSendDraft"],
  stableId: string,
  text: string,
  files: File[] | undefined,
  replyDraft: StoredReplyDraft | undefined,
): boolean {
  if (restored === null || restored.stableId !== stableId) return true;
  return sameInputPayload(restored, text, files, replyDraft);
}

function sameInputPayload(
  previous: Pick<QueuedMessage, "text" | "files" | "replyDraft">,
  text: string,
  files: File[] | undefined,
  replyDraft: StoredReplyDraft | undefined,
) {
  const outgoing = files ?? [];
  return (
    previous.text === text &&
    outgoing.length === (previous.files?.length ?? 0) &&
    outgoing.every((file, index) => previous.files?.[index] === file) &&
    JSON.stringify(previous.replyDraft ?? null) === JSON.stringify(replyDraft ?? null)
  );
}

function recordFailedSendDraft(failed: NonNullable<ConversationState["failedSendDraft"]>) {
  const previous = setterForState(failed.conversationId)?.failedSendDraft;
  if (previous?.locallyAdmitted && previous.stableId !== failed.stableId) {
    // Both sends can fail while their composer is unmounted.
    takeFailedSendDraft(failed.conversationId, true, true);
  }
  setterFor(failed.conversationId)({ failedSendDraft: failed });
}

/** Consume a session's failed send once, retaining retry identity only when restored. */
export function takeFailedSendDraft(
  conversationId: string,
  hasDraft: boolean,
  keepForRetry = false,
) {
  const state = setterForState(conversationId);
  const failed = state?.failedSendDraft;
  if (!state || !failed || failed.conversationId !== conversationId) return null;
  const delivered = committedItemProvesDelivery(state.blocks, failed);
  const restore = !hasDraft && !delivered;
  if (hasDraft && !delivered && keepForRetry && failed.stableId) {
    // The user edited the composer while the POST was pending. Keep the failed
    // payload with its deduplication id, without automatically starting a turn.
    const queued: QueuedMessage = {
      ...queuedWorkspaceContext(conversationId),
      ...recordedTarget(failed),
      ...(failed.hostId ? { hostId: failed.hostId } : {}),
      conversationId,
      text: failed.text,
      files: failed.files,
      replyDraft: failed.replyDraft,
      stableId: failed.stableId,
      queueId: `q_${failed.stableId}`,
      requiresRetry: true,
    };
    setActive((s) =>
      s.queuedMessages.some(
        (m) => m.conversationId === conversationId && m.stableId === failed.stableId,
      )
        ? {}
        : { queuedMessages: [...s.queuedMessages, queued] },
    );
  }
  const patch: Partial<ConversationState> = { failedSendDraft: null };
  if (!delivered) patch.pendingRetryStableId = restore ? (failed.stableId ?? null) : null;
  // A discarded failure must not untrack an earlier draft still in the composer.
  if (restore && failed.stableId)
    patch.restoredSendDraft = {
      conversationId,
      ...recordedTarget(failed),
      ...(failed.hostId ? { hostId: failed.hostId } : {}),
      stableId: failed.stableId,
      text: failed.text,
      files: failed.files,
      replyDraft: failed.replyDraft,
      serverRefused: failed.serverRefused,
      delivered: false,
    };
  setterFor(conversationId)(patch);
  return restore ? failed : null;
}

/**
 * Retract a failed-send draft once its message is proven delivered.
 *
 * A committed item under the send's `stable_id` means the POST reached the
 * server. Clears an un-restored draft, flips a restored one to `delivered` so
 * the composer drops its text, and stops the next send from reusing the id
 * (the store would dedupe it away).
 *
 * The server persists before it forwards, so a persisted item alone does not
 * prove the runner took the message. `"persisted"` proof (a reconnect
 * snapshot or window rehydrate) therefore retracts only a draft whose send
 * got no server answer: the acknowledgement was lost and the item is its
 * durable trace. A draft the server refused (`serverRefused`) keeps its text
 * and retry id until a live `"consumed"` acknowledgement, which the server
 * publishes only after a successful forward.
 *
 * @param s - The conversation's state.
 * @param committedItemIds - Item ids just committed (live event or snapshot).
 * @param proof - `"consumed"` for a `session_input_consumed` event,
 *   `"persisted"` for items read back from a snapshot.
 * @returns The state patch, empty when nothing matches.
 */
function retractDeliveredSendDraft(
  s: ChatState,
  committedItemIds: ReadonlySet<string>,
  proof: "consumed" | "persisted",
): Partial<ChatState> {
  const patch: Partial<ChatState> = {};
  type Tracked = { stableId?: string; serverRefused?: boolean } | null;
  const delivered = (draft: Tracked): boolean => {
    const stableId = draft?.stableId;
    if (stableId === undefined || !committedItemIds.has(stableId)) return false;
    return proof === "consumed" || draft?.serverRefused !== true;
  };
  if (delivered(s.failedSendDraft)) {
    patch.failedSendDraft = null;
  }
  if (
    s.restoredSendDraft !== null &&
    !s.restoredSendDraft.delivered &&
    delivered(s.restoredSendDraft)
  ) {
    patch.restoredSendDraft = { ...s.restoredSendDraft, delivered: true };
  }
  // The retry id belongs to the restored draft it came from, so a refused
  // send keeps it: an untouched resend must still dedupe against the item.
  const retryId = s.pendingRetryStableId;
  if (retryId !== null) {
    const owner =
      s.restoredSendDraft?.stableId === retryId ? s.restoredSendDraft : { stableId: retryId };
    if (delivered(owner)) patch.pendingRetryStableId = null;
  }
  return patch;
}

/**
 * Whether a session snapshot records the runner refusing the send `stableId`.
 *
 * An attributed rejection names its item and holds whatever the session is
 * doing now; the unattributed record of a server predating the item id stands
 * for any send, but only while the session is still `failed` by it.
 *
 * @param session - A session snapshot.
 * @param stableId - The send's stable id (its persisted item id).
 * @returns `true` when the snapshot's `runner_rejected_event` applies to it.
 */
function snapshotRefusesSend(session: Session, stableId: string): boolean {
  const rejection = session.lastTaskError;
  if (rejection?.code !== "runner_rejected_event") return false;
  if (rejection.item_id !== undefined) return rejection.item_id === stableId;
  return session.status === "failed";
}

/**
 * Ask the server what became of a send whose POST got no answer.
 *
 * The server records a runner rejection before it answers the POST, so a
 * snapshot fetched after the failure is conclusive where one merged during the
 * send may not be.
 *
 * @param sessionId - The session the send was posted to.
 * @param stableId - The send's stable id.
 * @returns `"refused"` or `"delivered"`, or `null` when the fetch itself fails.
 */
async function sendVerdictFromServer(
  sessionId: string,
  stableId: string,
): Promise<"refused" | "delivered" | null> {
  try {
    const session = await getSessionSlim(sessionId);
    return snapshotRefusesSend(session, stableId) ? "refused" : "delivered";
  } catch {
    return null;
  }
}

/** The messages the server keeps until the agent has read them. */
function waitingInputIds(session: Session): string[] {
  return (session.pendingInputs ?? []).flatMap((input) => (input.itemId ? [input.itemId] : []));
}

/** Whether the server has a message whose POST got no answer. */
async function waitsForAgent(sessionId: string, stableId: string): Promise<boolean> {
  try {
    return waitingInputIds(await getSessionSlim(sessionId)).includes(stableId);
  } catch {
    return false;
  }
}

/**
 * The send a previous page of this tab left unanswered, as a failed-send draft.
 *
 * `send` records each message's text before its POST and drops it once the
 * POST settles. A record found on a cold bind therefore comes from a page that
 * reloaded or closed mid-send, e.g. while the server held the POST for a
 * sandbox wake, which persists nothing until the wake ends. Only the sender
 * gets the text back, and only if the snapshot holds no item under its stable
 * id. Matching text is no proof: another message can say the same thing.
 *
 * @param conversationId - The session being bound.
 * @param items - The snapshot's committed items.
 * @param waiting - The snapshot's messages the agent has yet to read.
 * @returns The draft to restore, or `null`.
 */
function unsentSendToRestore(
  conversationId: string,
  items: readonly ConversationItem[],
  waiting: readonly PendingInput[] = [],
): ConversationState["failedSendDraft"] {
  const unsent = peekUnsentSend(conversationId);
  // A send still open in this tab settles on its own.
  if (unsent === null || inFlightSends.has(unsent.stableId)) return null;
  const viewerId = getCurrentUserId();
  // The viewer can't be checked before identity resolves; try again once it does.
  if (viewerId === null) {
    restoreUnsentSendOnceIdentified(conversationId, items, waiting);
    return null;
  }
  forgetUnsentSend(conversationId, unsent.stableId);
  // Another account has signed in to this tab since.
  if (
    unsent.authorId !== viewerId ||
    (unsent.queueOwner && unsent.queueOwner !== draftPersistenceScope())
  )
    return null;
  if (
    waiting.some((input) => input.itemId === unsent.stableId) ||
    items.some(
      (item) =>
        item.id === unsent.stableId ||
        (isMessageItem(item) && item.role === "user" && item.settled_input_id === unsent.stableId),
    )
  )
    return null;
  return {
    conversationId,
    text: unsent.text,
    files: [],
    stableId: unsent.stableId,
    ...recordedTarget(unsent),
    ...(unsent.hostId ? { hostId: unsent.hostId } : {}),
    ...(unsent.replyDraft ? { replyDraft: unsent.replyDraft } : {}),
    serverRefused: false,
  };
}

/**
 * Finish a restore `unsentSendToRestore` put off until `/v1/me` names the viewer.
 * The bind has already painted, so the draft goes straight onto the session's
 * entry. Subscribing keeps a failed probe retrying.
 *
 * @param conversationId - The session whose bind put the restore off.
 * @param items - That bind's snapshot items.
 * @param waiting - That bind's messages the agent has yet to read.
 */
function restoreUnsentSendOnceIdentified(
  conversationId: string,
  items: readonly ConversationItem[],
  waiting: readonly PendingInput[],
): void {
  const unsubscribe = subscribeIdentity(() => {
    if (getCurrentUserId() === null) return;
    unsubscribe();
    // An evicted session keeps the record for its next bind.
    if (isConversationDisposed(conversationId)) return;
    const draft = unsentSendToRestore(conversationId, items, waiting);
    if (draft === null) return;
    setterFor(conversationId)((state) =>
      state.failedSendDraft === null ? { failedSendDraft: draft } : {},
    );
  });
}

/**
 * Reconcile a failed-send draft against a reconnect snapshot.
 *
 * A snapshot item under the draft's stable id proves delivery (see
 * `retractDeliveredSendDraft`) unless the snapshot also records the runner
 * refusing that send (see `snapshotRefusesSend`): the server persists the
 * rejection before answering the POST, so a refusal whose answer was lost still
 * surfaces here. Such a draft is flagged `serverRefused` and kept, text and
 * retry id included.
 *
 * @param s - The conversation's state.
 * @param itemIds - Item ids the snapshot holds.
 * @param session - The reconnect snapshot.
 * @returns The state patch, empty when nothing matches.
 */
function reconcileSendDraftWithSnapshot(
  s: ChatState,
  itemIds: ReadonlySet<string>,
  session: Session,
): Partial<ChatState> {
  if (session.lastTaskError?.code !== "runner_rejected_event") {
    return retractDeliveredSendDraft(s, itemIds, "persisted");
  }
  const refused = (stableId: string | undefined): boolean =>
    stableId !== undefined && itemIds.has(stableId) && snapshotRefusesSend(session, stableId);
  const patch: Partial<ChatState> = {};
  const failed = s.failedSendDraft;
  if (failed !== null && failed.serverRefused !== true && refused(failed.stableId)) {
    patch.failedSendDraft = { ...failed, serverRefused: true };
  }
  const restored = s.restoredSendDraft;
  if (
    restored !== null &&
    !restored.delivered &&
    restored.serverRefused !== true &&
    refused(restored.stableId)
  ) {
    patch.restoredSendDraft = { ...restored, serverRefused: true };
  }
  // Every other draft the snapshot holds an item for was delivered: the
  // rejection names a different message.
  return { ...patch, ...retractDeliveredSendDraft({ ...s, ...patch }, itemIds, "persisted") };
}

/**
 * Drop the failure cards of unanswered sends that have since committed.
 *
 * A send commits under its stable id, except on a native terminal: the mirror
 * has its own id and prepends markers for uploads, so a new message whose text
 * is otherwise the send's delivers it, one send per message. Older messages
 * don't count, as they can say the same thing. A send the snapshot records the
 * runner refusing keeps its card.
 *
 * @param blocks - The conversation's blocks.
 * @param committedIds - Ids of items known committed.
 * @param newUserTexts - Normalized texts of user messages new since the cards.
 * @param snapshot - The snapshot that supplied the commits, if any.
 * @returns `blocks` itself when no card is dropped.
 */
function withoutDeliveredSendFailureCards(
  blocks: AnyBlock[],
  committedIds: ReadonlySet<string>,
  newUserTexts: readonly string[],
  snapshot?: Session,
): AnyBlock[] {
  const unclaimedTexts = newUserTexts.map(withoutAttachedMarkers);
  const kept = blocks.filter((block) => {
    const send = block.type === "error" ? block.unansweredSend : undefined;
    if (send === undefined) return true;
    if (snapshot !== undefined && snapshotRefusesSend(snapshot, send.stableId)) return true;
    if (committedIds.has(send.stableId)) return false;
    const claimed = send.text === undefined ? -1 : unclaimedTexts.indexOf(send.text);
    if (claimed === -1) return true;
    unclaimedTexts.splice(claimed, 1);
    return false;
  });
  return kept.length === blocks.length ? blocks : kept;
}

/**
 * Build the committed user-message content from a consumed event,
 * preserving optimistic file blocks the native transcript drops.
 *
 * Native sessions' `session.input.consumed` round-trips through the
 * transcript forwarder, which carries only text — no input_image /
 * input_file. When the server content has no file blocks, prepend the
 * ones from the matched optimistic bubble so the thumbnail stays
 * visible. Falls back to the pending content when the event carries no
 * user-message payload at all.
 *
 * @param event - The consumed event.
 * @param pendingContent - Content of the optimistic bubble being promoted, or null when none matched.
 * @returns The content to commit, or null when neither source has content.
 */
function committedContentFor(
  event: SessionInputConsumedEvent,
  pendingContent: MessageContentBlock[] | null,
): MessageContentBlock[] | null {
  const serverContent = userContentFromEvent(event);
  if (!serverContent) return pendingContent;
  return preserveInputAttachments(serverContent, pendingContent);
}

/** Record whether the agent has read a conversation message. Once read, it stays read. */
function withInputRead(blocks: AnyBlock[], itemId: string, read: boolean): AnyBlock[] {
  const at = blocks.findLastIndex(
    (block) => block.type === "user_message" && block.ctx.itemId === itemId,
  );
  const block = blocks[at];
  if (block?.type !== "user_message" || block.awaitingAgent === false) return blocks;
  if (read ? !block.awaitingAgent : block.awaitingAgent) return blocks;
  return blocks.with(at, { ...block, awaitingAgent: !read });
}

/**
 * Reconcile merged snapshot receipts and show which messages the agent still has to read.
 *
 * @param requestedWith - Items shown when the snapshot was requested. It says nothing about later ones.
 */
function withWaitingInputs(
  blocks: AnyBlock[],
  session: Session,
  requestedWith: ReadonlySet<string | null>,
): AnyBlock[] {
  const waiting = new Set(
    (session.pendingInputs ?? []).flatMap((input) =>
      input.inConversation && input.itemId ? [input.itemId] : [],
    ),
  );
  let next = blocks;
  for (const block of blocks) {
    const { itemId } = block.ctx;
    if (block.type !== "user_message" || !itemId) continue;
    if (waiting.has(itemId)) next = withInputRead(next, itemId, false);
    else if (block.awaitingAgent && requestedWith.has(itemId))
      next = withInputRead(next, itemId, true);
  }
  return reconcileRecoveredQuestions(next, session.id);
}

// Replay keeps itemless cards alongside saved items. Pair them after merging
// so the receipt wins even if a missing waiter made the old card unavailable.
function reconcileRecoveredQuestions(blocks: AnyBlock[], sessionId: string): AnyBlock[] {
  return blocks.some((block) => block.type === "elicitation" && block.phase === "question_receipt")
    ? reconcileQuestionBatches(blocks, sessionId)
    : blocks;
}

/** Reconcile committed user items using only exact submission identities. */
function reconcileExactPendingInputs(
  blocks: AnyBlock[],
  state: ChatState,
  pendingUserMessages = state.pendingUserMessages,
): Pick<ConversationState, "blocks" | "pendingUserMessages"> & Partial<ConversationState> {
  const pendingById = indexPendingInputs(
    pendingUserMessages.filter((pending) => !pending.initialDraft),
  );
  const consumed = new Set<string>();
  const settledInputIds = new Set<string>();
  const reconciled = blocks.map((block) => {
    if (block.type !== "user_message" || block.ctx.responseId === "pending_input") return block;
    // Generic item IDs can predate a refusal; server receipts record the queue decision.
    if (block.inputStableId && inFlightSends.has(block.inputStableId))
      inFlightSends.set(block.inputStableId, true);
    if (block.settledInputId) {
      settledInputIds.add(block.settledInputId);
      if (inFlightSends.has(block.settledInputId)) inFlightSends.set(block.settledInputId, true);
    }
    if (!pendingById.size) return block;
    const pending = receiptInputIds(block)
      .map((id) => pendingById.get(id))
      .find((candidate) => candidate && !consumed.has(candidate.tempId));
    if (!pending) return block;
    consumed.add(pending.tempId);
    if (block.settledInputId) return { ...block, stableKey: block.stableKey ?? pending.tempId };
    const communication = block.communication ?? pending.communication;
    return {
      ...block,
      ...(pending.inConversation && block.awaitingAgent !== false ? { awaitingAgent: true } : {}),
      stableKey: block.stableKey ?? pending.tempId,
      content: preserveInputAttachments(block.content, pending.content),
      ...(communication ? { communication } : {}),
      ctx: {
        ...block.ctx,
        ...(block.ctx.createdBy === undefined && pending.author !== undefined
          ? { createdBy: pending.author }
          : {}),
        ...(block.ctx.clientCreatedAtS === undefined && pending.createdAtS !== undefined
          ? { clientCreatedAtS: pending.createdAtS }
          : {}),
      },
    };
  });
  const nextBlocks = consumed.size ? reconciled : blocks;
  return {
    ...(settledInputIds.size ? retractDeliveredSendDraft(state, settledInputIds, "consumed") : {}),
    blocks: settledInputIds.size
      ? withoutDeliveredSendFailureCards(nextBlocks, settledInputIds, [])
      : nextBlocks,
    pendingUserMessages: consumed.size
      ? pendingUserMessages.filter((pending) => !consumed.has(pending.tempId))
      : pendingUserMessages,
  };
}

/** Fill provenance and uploads when a persisted item beats its pending receipt. */
function reconcileCommittedInput(
  blocks: AnyBlock[],
  event: SessionInputConsumedEvent,
  pending?: PendingUserMessage,
  communication?: MessageCommunication,
): AnyBlock[] {
  let changed = false;
  const reconciled = blocks.map((block) => {
    if (block.type !== "user_message" || block.ctx.itemId !== event.itemId) return block;
    const provenance = block.communication ?? communication ?? pending?.communication;
    const userAuthored = provenance
      ? block.userAuthored
      : block.userAuthored || isHumanAuthoredInput(event) || (pending && !pending.communication);
    const isMeta = isMetaInput(event) ? true : block.isMeta;
    const content = pending
      ? preserveInputAttachments(block.content, pending.content)
      : block.content;
    const stableKey = block.stableKey ?? pending?.tempId;
    if (
      provenance === block.communication &&
      Boolean(userAuthored) === Boolean(block.userAuthored) &&
      isMeta === block.isMeta &&
      content === block.content &&
      stableKey === block.stableKey
    )
      return block;
    changed = true;
    return {
      ...block,
      userAuthored: userAuthored === true,
      isMeta,
      content,
      stableKey,
      ...(provenance ? { communication: provenance } : {}),
    };
  });
  return changed ? reconciled : blocks;
}

/**
 * A committed user-message block carrying the server item id.
 *
 * @param itemId - Server-assigned conversation item id (for dedup + nav).
 * @param content - The committed message content.
 * @param stableKey - The optimistic bubble's temp id when this block is
 *   promoted from one, so the rendered bubble keeps the same React key
 *   across the swap (no remount/flink). Omit for foreign/TUI messages
 *   that had no optimistic predecessor — they mount fresh.
 */
function committedUserBlock(
  itemId: string,
  content: MessageContentBlock[],
  stableKey?: string,
  createdBy?: string,
  createdAtS?: number,
  userAuthored = false,
  isMeta = false,
  communication?: MessageCommunication,
): UserMessageBlock {
  return {
    type: "user_message",
    userAuthored: !communication && userAuthored,
    isMeta,
    ...(communication ? { communication } : {}),
    ctx: {
      agent: null,
      depth: 0,
      turn: 0,
      timestamp: 0,
      responseId: "",
      itemId,
      // Live human-author attribution (multi-user); omit when absent so
      // null carries no author. Mirrors itemsToBlocks on cold load.
      ...(createdBy !== undefined ? { createdBy } : {}),
      // Client clock — see blockStream.ctx; keeps server-stamped
      // `createdAtS` comparisons single-clock. A promoted optimistic
      // bubble keeps its send-time stamp rather than re-stamping now.
      ...(createdAtS !== undefined ? { clientCreatedAtS: createdAtS } : {}),
    },
    content,
    stableKey,
  };
}

interface RefetchRunnerBackedSessionStateOptions {
  /** Force the AP server to re-read runner-backed caches before returning. */
  refreshState?: boolean;
  /** Apply the broader binding metadata patch in addition to capabilities. */
  applyBindingPatch?: boolean;
  /** The server has signalled that its model-options cache is populated. */
  modelOptionsResolved?: boolean;
}

/**
 * Refetch runner-backed session state and apply it to the store.
 *
 * Native model options are runner-owned. When a session
 * binds before those background fetches land, the snapshot carries empty
 * lists. The server later sends a bare nudge; refetching the snapshot is
 * how the store pulls the cache-warmed fields without clobbering live chat
 * state. Runner-online refreshes can also ask the server to pierce stale
 * caches and then re-apply binding metadata that is safe to update out of
 * band (agent labels, harness, terminal-pending, sandbox state).
 *
 * Best-effort and race-guarded: a failed fetch (runner dropped again
 * mid-flight) leaves existing state in place, and a result for a
 * conversation the user has since switched away from is dropped.
 *
 * :param conversationId: The session to refetch, e.g. ``"conv_abc123"``.
 * :param options: Whether to force a runner-backed refresh and apply the
 *     broader binding patch.
 */
async function refetchRunnerBackedSessionState(
  conversationId: string,
  options: RefetchRunnerBackedSessionStateOptions = {},
): Promise<void> {
  // Liveness, not foreground: `session_model_options` events are
  // one-shot nudges with no replay, and a live background conversation is never
  // re-bound on return — dropping the nudge here would leave its
  // model catalog empty for as long as the entry stays live.
  const entry = conversationRegistry.peek(conversationId);
  if (!entry || entry.disposed) return;
  const authority = sessionMetadataAuthority();
  const current = () => !entry.disposed && sessionMetadataAuthority() === authority;
  const launchBeforeFetch = mcpStartupBeforeSnapshot(
    conversationId,
    setterForState(conversationId),
  );
  let session: Session;
  try {
    if (queryClient !== null) {
      session = await queryClient.fetchQuery({
        queryKey: ["session", conversationId],
        queryFn: () => getSessionSlim(conversationId, { refreshState: options.refreshState }),
        staleTime: 0,
        retry: false,
      });
    } else {
      session = await getSessionSlim(conversationId, { refreshState: options.refreshState });
    }
    if (options.modelOptionsResolved === true && (session.codexModelOptions ?? []).length === 0) {
      // The event can race the bind snapshot's in-flight query. Once that
      // request settles, issue a second read instead of accepting its stale [].
      session = await getSessionSlim(conversationId);
      if (!current() || session.id !== conversationId) return;
      queryClient?.setQueryData(["session", conversationId], session);
    }
  } catch {
    // The runner may have dropped again before the fetch landed. Keep
    // the existing state rather than wiping it on a transient error.
    return;
  }
  // The conversation may have been backgrounded (or evicted) while the request
  // was in flight. Runner-backed state is conversation-scoped, so apply it to
  // the conversation it was fetched for rather than dropping it — a background
  // session's model catalog must be there when the user
  // returns. `setterForState` / `setterFor` no-op once it has been evicted.
  if (!current() || session.id !== conversationId) return;
  const currentState = setterForState(conversationId);
  if (currentState === null) return;
  if (options.modelOptionsResolved === true && (session.codexModelOptions ?? []).length > 0) {
    racedNativeModelOptions.set(conversationId, session.codexModelOptions ?? []);
  }
  // A delayed catalog only hydrates this session's runner-backed state.
  const statePatch: Partial<ConversationState> =
    options.applyBindingPatch === true
      ? sessionBindingPatch(session, currentState, launchBeforeFetch)
      : { codexModelOptions: session.codexModelOptions ?? [] };
  setterFor(conversationId)(statePatch);
}

/**
 * Normalized plain text of a user message's content blocks.
 *
 * Joins the text blocks (input_text / output_text) and collapses
 * whitespace so a transcript round-trip that reflows spacing still
 * matches the originally-POSTed text. Returns "" when the content
 * carries no text (e.g. an image-only message); callers treat that as
 * "can't dedupe by text".
 */
function messageContentText(content: MessageContentBlock[]): string {
  return content
    .map((b) => (b.type === "input_text" || b.type === "output_text" ? b.text : ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Match a sent `!cmd` using the server's whitespace normalization.
 * Unsent drafts and empty commands cannot acknowledge a submission.
 *
 * @param bubble - A queued optimistic bubble.
 * @param command - The mirrored command, without its leading `!`.
 */
function isShellCommandBubble(bubble: PendingUserMessage, command: string): boolean {
  const wanted = command.replace(/\s+/g, " ").trim();
  if (bubble.initialDraft || wanted === "") return false;
  const text = messageContentText(bubble.content);
  return text.startsWith("!") && text.slice(1).trimStart() === wanted;
}

/** Bound replay protection to the server's maximum pending queue size. */
const MAX_SETTLED_SHELL_INPUTS = 64;

/**
 * Normalized texts of the committed user-message blocks in `blocks`,
 * dropping empties (image-only messages). The dedup baseline for the
 * the snapshot replay in `bindStream`.
 */
function committedUserTextsOf(blocks: AnyBlock[]): string[] {
  return blocks
    .filter(
      (b): b is UserMessageBlock =>
        b.type === "user_message" && !b.communication && !b.settledInputId,
    )
    .map((b) => messageContentText(b.content))
    .filter((text) => text.length > 0);
}

/**
 * Canonical JSON key for message content blocks, for correlating a
 * restored in-flight optimistic bubble with a server `pending_inputs`
 * entry by content equality. The server stores the POSTed blocks
 * verbatim, so an exact structural match means "same message" — keys
 * are sorted so serialization order can't break it. Unlike the
 * text-based dedupe this also correlates image-only messages, whose
 * empty text is otherwise unmatchable.
 */
function contentKeyOf(content: MessageContentBlock[]): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v !== null && typeof v === "object") {
      const rec = v as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(rec)
          .sort()
          .map((k) => [k, canonical(rec[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(canonical(content));
}

const resourceItemRecoveries = new WeakMap<ConversationEntry, Set<string>>();

/** Restore a missed activity item only from authorized history and canonical neighbors. */
async function recoverMissingUpdatedResourceItem(
  conversationId: string,
  itemId: string,
  generation: number,
): Promise<void> {
  const entry = conversationRegistry.peek(conversationId);
  if (!entry || entry.disposed) return;
  const initial = entry.getState();
  if (
    initial.historyGeneration !== generation ||
    initial.blocks.some((block) => block.ctx.itemId === itemId)
  )
    return;

  const scopeNow = () =>
    JSON.stringify([getTriuneServerIdentity(), getBasePath(), getCurrentUserId()]);
  const scope = scopeNow();
  const fetcher = getTriuneHostConfig().fetcher;
  const binding = initial.abortController;
  const current = () =>
    conversationRegistry.peek(conversationId) === entry &&
    !entry.disposed &&
    entry.getState().historyGeneration === generation &&
    entry.getState().abortController === binding &&
    binding?.signal.aborted !== true &&
    scopeNow() === scope &&
    getTriuneHostConfig().fetcher === fetcher;
  if (!current()) return;
  const key = JSON.stringify([scope, conversationId, generation, itemId]);
  const pending = resourceItemRecoveries.get(entry) ?? new Set<string>();
  if (pending.has(key)) return;
  pending.add(key);
  resourceItemRecoveries.set(entry, pending);

  const noticeId = `activity-recovery:${key}`;
  const unavailable = () =>
    toast.info("Activity update is unavailable in the loaded history.", { id: noticeId });
  const oldestId =
    initial.oldestItemId ?? initial.blocks.find((block) => block.ctx.itemId)?.ctx.itemId;
  const loadedIds = new Set(initial.blocks.map((block) => block.ctx.itemId));
  const controller = new AbortController();
  const abort = () => controller.abort();
  binding?.signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, ACTIVE_SESSION_STATUS_RECONCILE_TIMEOUT_MS);
  try {
    if (!oldestId) {
      unavailable();
      return;
    }
    let items: ConversationItem[] = [];
    let cursor: string | undefined;
    const cursors = new Set<string>();
    // Each page depends on the previous cursor; never scan past the loaded window.
    /* oxlint-disable no-await-in-loop */
    for (;;) {
      const page = await fetchSessionItemsPage(conversationId, {
        olderThan: cursor,
        limit: HISTORY_REPAIR_PAGE_SIZE,
        signal: controller.signal,
      });
      if (!current() || entry.getState().blocks.some((block) => block.ctx.itemId === itemId))
        return;
      items = [...page.items, ...items];
      const oldestIndex = items.findIndex((item) => item.id === oldestId);
      if (oldestIndex >= 0) items = items.slice(oldestIndex);
      const found = items.some((item) => item.id === itemId);
      if (
        oldestIndex >= 0 ||
        !page.hasMore ||
        (found && items.some((item) => loadedIds.has(item.id)))
      )
        break;
      cursor = page.items[0]?.id;
      if (!cursor || cursors.has(cursor))
        throw new Error("Activity history cursor did not advance");
      cursors.add(cursor);
    }
    /* oxlint-enable no-await-in-loop */

    const canonical = items.find((item) => item.id === itemId && item.type === "resource_event");
    if (!canonical) {
      unavailable();
      return;
    }
    const canonicalBlocks = itemsToBlocks(items);
    const recoveredIndex = canonicalBlocks.findIndex(
      (block) =>
        block.ctx.itemId === itemId &&
        block.type === "native_tool" &&
        block.toolType === "subagent_activity",
    );
    if (recoveredIndex < 0) {
      unavailable();
      return;
    }
    const recovered = canonicalBlocks[recoveredIndex]!;
    let inserted = false;
    entrySetter(entry)((state) => {
      if (!current() || state.blocks.some((block) => block.ctx.itemId === itemId)) return {};
      let previous = -1;
      let next = -1;
      for (let index = recoveredIndex - 1; index >= 0; index -= 1) {
        const neighborId = canonicalBlocks[index]!.ctx.itemId;
        if (!neighborId) continue;
        previous = state.blocks.findLastIndex((block) => block.ctx.itemId === neighborId);
        if (previous >= 0) break;
      }
      for (let index = recoveredIndex + 1; index < canonicalBlocks.length; index += 1) {
        const neighborId = canonicalBlocks[index]!.ctx.itemId;
        if (!neighborId) continue;
        next = state.blocks.findIndex((block) => block.ctx.itemId === neighborId);
        if (next >= 0) break;
      }
      if ((previous < 0 && next < 0) || (next >= 0 && previous >= next)) return {};
      const insertion = previous >= 0 ? previous + 1 : next;
      inserted = true;
      return {
        blocks: [...state.blocks.slice(0, insertion), recovered, ...state.blocks.slice(insertion)],
      };
    });
    if (inserted) toast.dismiss(noticeId);
    else if (current()) unavailable();
  } catch (error) {
    if (!current() || entry.getState().blocks.some((block) => block.ctx.itemId === itemId)) return;
    const status = error instanceof ApiError ? error.status : null;
    if (status === 401 || status === 403 || status === 404) {
      toast.error(
        status === 401
          ? "Sign in again to restore this activity update."
          : status === 403
            ? "Activity update is unavailable because access was denied."
            : "Activity update is no longer available.",
        { id: noticeId },
      );
    } else {
      toast.error("Activity update could not be restored.", {
        id: noticeId,
        action: {
          label: "Retry",
          onClick: () => {
            if (current())
              return recoverMissingUpdatedResourceItem(conversationId, itemId, generation);
            return undefined;
          },
        },
      });
    }
  } finally {
    clearTimeout(timeout);
    binding?.signal.removeEventListener("abort", abort);
    pending.delete(key);
  }
}

async function reconcileWorkspace(id: string) {
  const entry = conversationRegistry.peek(id);
  const authority = sessionMetadataAuthority();
  try {
    const snapshot = await getSessionSlim(id);
    if (!entry || entry.disposed || authority !== sessionMetadataAuthority() || snapshot.id !== id)
      return;
    entrySetter(entry)((state) => sessionWorkspacePatch(state, snapshot));
  } catch (error) {
    // Keep the existing guard until a later snapshot or terminal event.
    console.warn("Could not verify the workspace transition", error);
  }
}

/**
 * Apply store side effects for a `session.*` SSE event.
 *
 * Exported for direct unit testing — production code reaches this
 * via the `tapSessionEvents` generator wrapping the parsed SSE
 * stream inside `pumpStreamEvents`. The reducer (`BlockStream`)
 * deliberately ignores these events; session-scoped state lives on
 * the store, not on the reducer's internal state machine.
 *
 * :param event: the parsed stream event.
 * :param streamConversationId: the conversation whose stream delivered this
 *     event — the conversation these writes land on, foreground or background.
 *     See {@link applyToConversation}. Omit only in tests that mean "as if
 *     delivered by the active conversation's stream".
 *
 * No-op for events outside the `session.*` family.
 */
export function handleSessionEvent(event: StreamEvent, streamConversationId?: string): void {
  // Routing is by DELIVERING STREAM, not by event payload: several events
  // (`session.input.consumed`, `session.interrupted`, `session.resource.created`)
  // carry no conversation id at all, so their contents can't say where they
  // belong. Default to the active conversation so a caller that omits the id
  // keeps today's behaviour.
  const sourceConversationId = streamConversationId ?? useChatStore.getState().conversationId;

  /**
   * Write conversation-scoped state onto the conversation whose stream
   * delivered this event — which may be a BACKGROUND one.
   *
   * Every branch below that touches `ConversationState` must go through this
   * rather than `useChatStore.setState` directly. That setter writes the root
   * store, which is only a projection of the conversation on screen: a
   * background stream's writes would be dropped there (its events would vanish,
   * leaving e.g. an optimistic user bubble that never commits), and an
   * unguarded write would paint its status onto the visible conversation.
   * Routing to the entry does both jobs at once — the registry mirrors the
   * active entry back onto the root, so the visible conversation still updates.
   *
   * No-op when the conversation is no longer live (evicted / released), so
   * a late event can't resurrect state for it.
   */
  const applyToConversation = (
    patch: Partial<ConversationState> | ((s: ChatState) => Partial<ConversationState>),
  ): void => {
    setterFor(sourceConversationId)((state) => {
      const next = typeof patch === "function" ? patch(state) : patch;
      if (event.type !== "session_input_consumed") return next;
      // A trusted receipt may promote a native ID before its POST returns.
      for (const block of next.blocks ?? state.blocks) {
        if (block.type !== "user_message" || block.ctx.itemId !== event.itemId) continue;
        const promoted = state.pendingUserMessages.find(
          (pending) => pending.tempId === block.stableKey,
        );
        for (const identity of [
          event.itemId,
          event.data.input_stable_id,
          ...(block.ctx.aliases ?? []),
          promoted?.stableId,
        ])
          if (typeof identity === "string" && inFlightSends.has(identity))
            inFlightSends.set(identity, true);
      }
      if (event.position === undefined) return next;
      const blocks = (next.blocks ?? state.blocks).map((block) =>
        block.ctx.itemId === event.itemId
          ? {
              ...block,
              ctx: {
                ...block.ctx,
                position: event.position,
                ...(event.responseId ? { responseId: event.responseId } : {}),
                ...(event.createdAtS !== undefined ? { createdAtS: event.createdAtS } : {}),
              },
            }
          : block,
      );
      return { ...next, blocks };
    });
  };

  /**
   * Same as {@link applyToConversation}, for events that name their own target.
   *
   * Most `session.*` events carry a `conversationId`. That payload id is
   * authoritative — a session's stream can carry frames about a DIFFERENT
   * conversation (a sub-agent's, or a rotated-away session's) — so it has to
   * agree with the delivering stream before the write applies.
   */
  const applyToNamedConversation = (
    namedConversationId: string,
    patch: Partial<ConversationState> | ((s: ChatState) => Partial<ConversationState>),
  ): void => {
    if (namedConversationId !== sourceConversationId) return;
    applyToConversation(patch);
  };

  const settleLegacyPiCompact = (): void => {
    if (sourceConversationId === null) return;
    const s = setterForState(sourceConversationId);
    // Older Pi extensions finish compaction without running/idle events.
    // Only settle the synthetic control latch, never a prompt or a real turn.
    if (
      s?.sessionHarness !== "pi-native" ||
      s.status !== "streaming" ||
      s.sendLatchedAt === null ||
      s.sessionStatus === "running" ||
      s.activeResponse !== null ||
      s.pendingUserMessages.length > 0
    )
      return;
    applyToConversation({ status: "idle", sendLatchedAt: null });
    useChatStore.getState().flushBackgroundQueues();
  };

  switch (event.type) {
    case "session_codex_side_chat_availability_changed": {
      if (event.conversationId !== sourceConversationId || !queryClient) return;
      const client = queryClient;
      const queryKey = ["session", event.conversationId] as const;
      const snapshot = client.getQueryData<Session>(queryKey);
      const marker = event.terminalOnly ? "1" : "0";
      if (
        snapshot?.labels?.[WRAPPER_LABEL_KEY] === CODEX_NATIVE_SUBAGENT_WRAPPER &&
        snapshot.labels[CODEX_TERMINAL_SIDE_CHAT_LABEL_KEY] !== marker
      ) {
        client.setQueryData<Session>(queryKey, {
          ...snapshot,
          labels: { ...snapshot.labels, [CODEX_TERMINAL_SIDE_CHAT_LABEL_KEY]: marker },
        });
      }
      const refresh = () => client.invalidateQueries({ queryKey, exact: true, refetchType: "all" });
      // A cold query joins its first in-flight read even when invalidated.
      const firstRead =
        !snapshot && client.getQueryCache().find({ queryKey, exact: true })?.promise;
      if (firstRead) void firstRead.then(refresh, refresh);
      else void refresh();
      return;
    }
    case "session_peer_delivery_changed": {
      const { conversationId, messageId, deliveryState } = event;
      if (conversationId !== sourceConversationId) return;
      const viewer = getCurrentUserId();
      const server = getTriuneServerIdentity();
      void queryClient?.invalidateQueries({
        queryKey: ["peer-messages", viewer, server, conversationId],
        exact: true,
      });
      if (deliveryState === "queued") {
        refreshStartupInputReceipts(conversationId);
        void queryClient?.invalidateQueries({
          queryKey: ["peer-messages", "incoming", viewer, server, conversationId],
          exact: true,
        });
      }
      let outgoing = false;
      applyToConversation((state) => {
        const blocks = state.blocks.map((block) => {
          if (block.type !== "user_message" || block.communication?.message_id !== messageId)
            return block;
          outgoing ||=
            block.communication.source_conversation_id === conversationId &&
            block.communication.destination_conversation_id !== conversationId;
          const communication = updatePeerDelivery(block.communication, messageId, deliveryState);
          return communication === block.communication ? block : { ...block, communication };
        });
        const pending = state.pendingUserMessages.map((input) => {
          const communication = updatePeerDelivery(input.communication, messageId, deliveryState);
          return communication === input.communication ? input : { ...input, communication };
        });
        return {
          ...(blocks.some((block, index) => block !== state.blocks[index]) ? { blocks } : {}),
          ...(pending.some((input, index) => input !== state.pendingUserMessages[index])
            ? { pendingUserMessages: pending }
            : {}),
        };
      });
      if (!outgoing) void refreshIncomingPeerReceipt(conversationId, messageId);
      return;
    }
    case "session_item_updated": {
      applyToConversation((state) => {
        if (
          typeof event.item.id === "string" &&
          typeof event.item.position === "number" &&
          (event.item.type !== "resource_event" || !hasCommittedItem(state.blocks, event.item.id))
        ) {
          const blocks = upsertCanonicalItem(state.blocks, event.item as ConversationItem);
          return event.item.type === "message" && event.item.role === "user"
            ? reconcileExactPendingInputs(blocks, state)
            : { blocks };
        }
        const blocks = updateLoadedResourceItems(state.blocks, [event.item]);
        return blocks === state.blocks ? {} : { blocks };
      });
      const itemId = event.item.id;
      if (
        sourceConversationId &&
        typeof itemId === "string" &&
        event.item.type === "resource_event" &&
        // Sparse legacy updates still need canonical recovery; known non-activity metadata does not.
        (event.item.resource_type == null || event.item.resource_type === "session") &&
        (event.item.event_type == null ||
          event.item.event_type === "session.subagent.delegated" ||
          event.item.event_type === "session.subagent.returned")
      ) {
        const state = setterForState(sourceConversationId);
        if (state && !state.blocks.some((block) => block.ctx.itemId === itemId)) {
          void recoverMissingUpdatedResourceItem(
            sourceConversationId,
            itemId,
            state.historyGeneration,
          );
        }
      }
      break;
    }
    case "response_completed":
    case "response_failed":
      // Prefer contextTokens (last sub-call total) for the context ring — on
      // tool-call turns, totalTokens is the billing sum across all sub-calls
      // which inflates the ring. contextTokens is set only by multi-sub-call
      // executors (e.g. openai-agents); for all others it is null and we fall
      // back to totalTokens, which equals contextTokens for single-call turns.
      // A FAILED turn carries the usage the harness observed before dying
      // (e.g. the prompt size from an aborted model call): apply it the same
      // way, so the ring reflects real window fill instead of freezing at the
      // previous successful turn's value. Executors that report nothing on
      // failure leave usage null, which no-ops here.
      if (event.response.usage != null) {
        const ringTokens = event.response.usage.contextTokens ?? event.response.usage.totalTokens;
        if (ringTokens != null) {
          applyToConversation({ tokensUsed: ringTokens });
        }
      }
      return;
    case "session_todos":
      // Replace the todo list entirely — each event carries the full
      // current list, not a diff.
      applyToConversation({ todos: event.todos });
      return;
    case "session_background_tasks":
      applyToNamedConversation(event.conversationId, {
        backgroundTaskCount: event.backgroundTaskCount,
        backgroundTasks: event.backgroundTasks,
      });
      break;
    case "session_terminal_pending":
      // Toggle the Terminal-pill spinner. The runner sets pending=true
      // before auto-creating the terminal and clears it once the
      // terminal lands or auto-create fails.
      applyToConversation((s) => ({
        terminalPending: event.pending,
        mcpStartupLaunch: updateMcpStartupLaunch(s.mcpStartupLaunch, event.pending),
      }));
      return;
    case "session_sandbox_status":
      // `ready` clears the launch indicator and starts the launch grace (the runner is
      // up, its terminal not yet); `failed` keeps the reason so the page can explain
      // why the sandbox never came up.
      applyToConversation((s) =>
        event.stage === "ready"
          ? { sandboxStatus: null, sandboxActionDismissed: null, runnerLaunchedAt: Date.now() }
          : {
              sandboxStatus: {
                stage: event.stage,
                error: event.error,
                provider: event.provider,
                details: event.details,
              },
              // A dismissal lasts while the launch keeps asking; any other stage ends it.
              sandboxActionDismissed:
                event.stage === "action_required" ? s.sandboxActionDismissed : null,
            },
      );
      // The sandbox host is bound before its runner starts; refetch the binding and a
      // host list cached before that host registered, so the composer can name it.
      if (event.stage === "connecting" || event.stage === "ready") {
        void queryClient?.invalidateQueries({
          queryKey: ["session", event.conversationId],
          exact: true,
        });
        void queryClient?.invalidateQueries({ queryKey: ["hosts"] });
        // Cancel pre-binding requests too: invalidation alone reuses an initial fetch.
        void queryClient?.cancelQueries({
          queryKey: ["session-agent", event.conversationId],
          exact: true,
        });
        void queryClient?.invalidateQueries({
          queryKey: ["session-agent", event.conversationId],
          exact: true,
        });
        // The host binding is now durable. Learning it readdresses a stream
        // opened before provisioning, without depending on a browser send.
        void getSessionSlim(event.conversationId)
          .then((session) => {
            queryClient?.setQueryData(["session", event.conversationId], session);
            applyToConversation({ sessionHostId: session.hostId ?? null });
          })
          .catch(() => {});
      }
      return;
    case "session_mcp_startup": {
      // Mirror the harness's per-MCP-server startup map while the round
      // is in flight; cleared once no server is still `starting`.
      // Failures/cancellations are setup diagnostics (host logs), not
      // conversation content — retaining them rendered an inline notice
      // in the chat viewport and pinned the message-flow branch open.
      applyToConversation((s) => ({
        mcpStartup: activeMcpStartup(event.servers, s.mcpStartupLaunch.dismissed),
      }));
      return;
    }
    case "session_runtime_notices":
      if (queryClient && event.conversationId === sourceConversationId)
        runtimeNoticesChanged(queryClient, event.conversationId);
      return;
    case "session_usage": {
      // Apply only fields that arrived; a window-only broadcast must
      // not clobber tokensUsed (and vice versa), and a cost-only
      // broadcast (relay path) carries neither token field. The
      // per-bucket breakdown fields follow the same merge rule.
      const patch: {
        tokensUsed?: number;
        contextWindow?: number;
        sessionCostUsd?: number;
        sessionUsageByModel?: Record<string, ModelUsage>;
      } = {};
      if (event.contextTokens !== undefined) {
        patch.tokensUsed = event.contextTokens;
      }
      if (event.contextWindow !== undefined) {
        patch.contextWindow = event.contextWindow;
      }
      if (event.totalCostUsd !== undefined) {
        patch.sessionCostUsd = event.totalCostUsd;
      }
      if (event.usageByModel !== undefined) {
        patch.sessionUsageByModel = event.usageByModel;
      }
      if (event.totalCostUsd !== undefined || event.usageByModel !== undefined) {
        const entry =
          sourceConversationId === null
            ? undefined
            : conversationRegistry.peek(sourceConversationId);
        if (entry !== undefined && !entry.disposed) {
          // A same-value receipt is still newer than an in-flight usage read.
          const revisions = sessionUsageRevisions.get(entry);
          sessionUsageRevisions.set(entry, {
            cost: (revisions?.cost ?? 0) + (event.totalCostUsd !== undefined ? 1 : 0),
            models: (revisions?.models ?? 0) + (event.usageByModel !== undefined ? 1 : 0),
          });
        }
      }
      if (Object.keys(patch).length > 0) {
        applyToConversation(patch);
      }
      return;
    }
    case "session_model":
      // The harness's model report — the launch's own model, or a switch
      // made inside the pane. The value is VERBATIM (the harness's own
      // spelling); it lands on `llmModel`, the reported-model slot every
      // display surface renders from. The request (`sessionModelOverride`)
      // remains deliberately untouched: reports and requests are separate
      // roles. The report also settles any
      // pending switch: whatever the harness says it runs now IS the
      // outcome of the ask.
      applyToNamedConversation(event.conversationId, {
        llmModel: event.model,
        sessionModelSeeded: false,
        pendingModelChange: null,
      });
      return;
    case "error":
      if (event.error.code === "pi_compact_unavailable") settleLegacyPiCompact();
      // A `model_change_not_applied` error is the loud outcome of a model
      // ask the pane never took: settle the pending indicator (the chip
      // already shows the true model). The error block itself renders
      // through the BlockStream reducer as usual.
      if (event.error.code === "model_change_not_applied") {
        applyToConversation((s) =>
          s.pendingModelChange !== null ? { pendingModelChange: null } : {},
        );
      }
      return;
    case "session_title":
      // A `/rename` typed inside a native terminal. The server already
      // persisted `title`, so a reload restores it; patch the caches the
      // sidebar and session snapshot render from so the new name shows
      // without waiting for the next list reconcile. Writes are keyed by
      // the event's own conversation id, so no open-session guard is
      // needed (this stream only carries the open session anyway).
      // Sessions renamed while NOT open converge via the
      // `WS /v1/sessions/updates` diff instead.
      if (queryClient !== null) {
        overlayTitleIntoCaches(queryClient, event.conversationId, event.title);
      }
      return;
    case "session_reasoning_effort":
      // A thinking-level switch made inside a native terminal. The session's own
      // effective effort always lands, background included — a live conversation
      // is never re-bound on return, so dropping it here would leave the picker
      // wrong until a refresh.
      applyToNamedConversation(event.conversationId, {
        sessionReasoningEffort: event.reasoningEffort,
      });
      return;
    case "session_permission_mode":
      // Pane-driven (in-TUI shift+tab) or UI-driven; either way the server
      // has confirmed this is the session's live mode.
      applyToNamedConversation(event.conversationId, {
        claudePermissionMode: event.permissionMode,
      });
      return;
    case "session_collaboration_mode":
      // A Codex /plan switch made in either the web UI or native TUI.
      // Guard by conversation id so a late frame from an aborted stream
      // cannot paint Plan mode onto the newly-opened conversation.
      applyToNamedConversation(event.conversationId, { codexPlanMode: event.mode === "plan" });
      return;
    case "session_codex_approval_mode":
      // Native-observed subsequent-turn settings; an empty value clears
      // a preset label when the configured profile is custom or unknown.
      applyToNamedConversation(event.conversationId, {
        codexApprovalMode: event.approvalMode,
      });
      return;
    case "session_presence":
      // Full-state replacement — every presence event carries the
      // complete viewer list, so there is no join/leave ordering to
      // get wrong. Guarded by conversation id so a late frame from a
      // switched-away stream can't paint another session's viewers.
      applyToNamedConversation(event.conversationId, { viewers: event.viewers });
      return;
    case "session_agent_changed":
      // The session's bound agent changed. Apply the binding the event itself carries immediately,
      // then re-derive the label-dependent state (most importantly
      // isNativeTerminalSession, which gates the optimistic-bubble
      // lifecycle) from a fresh snapshot — the event is the only signal
      // an in-place switch produces; the URL doesn't change, so the
      // switchTo/bindStream path never re-runs.
      applyToNamedConversation(event.conversationId, {
        boundAgentId: event.agentId,
        boundAgentName: event.agentName,
      });
      void refreshSessionBinding(event.conversationId);
      // Refresh the header's agent card and the sidebar row for every
      // connected client (the switching client's dialog already does
      // this for itself; observers only learn about it here).
      queryClient?.invalidateQueries({ queryKey: ["session-agent", event.conversationId] });
      queryClient?.invalidateQueries({ queryKey: ["conversations"] });
      // The new agent may sit on the other side of an os_env boundary,
      // flipping Files-tab availability. Mark the environment stale WITHOUT
      // refetching: the server's post-switch runner reset hasn't run yet at
      // this point, so an immediate refetch would re-serve the OLD agent's
      // cached env. The reset publishes session.changed_files.invalidated
      // when done (the prompt refetch); this stale-mark is recovery for a
      // lost reset — the next focus/remount refetch corrects the tab.
      queryClient?.invalidateQueries({
        queryKey: ["workspace-environment", event.conversationId],
        refetchType: "none",
      });
      // The switch closes the old agent's terminals on the runner
      // (reset-state). The runner announces each close with a
      // `session.resource.deleted`, but the terminals cache is
      // SSE-primary with union-on-fetch semantics, so a missed event
      // would leave a dead terminal pinned forever. Reset the cache and
      // refetch from the authoritative endpoint; the new agent's
      // terminal still lands via its own `created` event (the queryFn
      // union keeps any entry that races the fetch).
      queryClient?.setQueryData<TerminalInfo[]>(terminalsQueryKey(event.conversationId), []);
      queryClient?.invalidateQueries({ queryKey: terminalsQueryKey(event.conversationId) });
      return;
    case "compaction_completed":
      settleLegacyPiCompact();
      // Update the context-ring immediately with the post-compaction token
      // estimate so the ring reflects the reduced context without waiting
      // for the next LLM response.completed event.
      if (event.totalTokens != null) {
        applyToConversation({ tokensUsed: event.totalTokens });
      }
      return;
    case "compaction_failed":
      settleLegacyPiCompact();
      // Compaction failed — history is unchanged. Remove every
      // compaction_loading block so the "Compacting…" shimmer disappears
      // without leaving a marker: a long compaction re-announces progress,
      // so more than one loading block may be present.
      applyToConversation((s) => {
        const blocks = withoutCompactionSpinners(s.blocks);
        return blocks === s.blocks ? {} : { blocks };
      });
      return;
    case "policy_denied":
      // Policy denied the user input — drop the optimistic bubble (the
      // server won't emit session.input.consumed for denied inputs, so
      // it would otherwise linger in the transcript). The "Working…"
      // indicator is driven by session.status, not this.
      applyToConversation({
        pendingUserMessages: [],
      });
      return;
    case "ui_open_file":
      emitUiOpenFile(event, sourceConversationId);
      return;
    case "browser_action_request":
      // Embedded-browser action: fan out to the relay hook (which claims,
      // executes, posts the result). No store state; no-op without a relay.
      // Carry the delivering conversation so the relay claims/dispatches against
      // the session that issued the action — a background conversation can emit
      // one while a different conversation is on screen, and claiming at the
      // visible session would be rejected as an owner mismatch.
      emitBrowserActionRequest(event, sourceConversationId);
      return;
    case "session_workspace": {
      const { conversationId, operationId, switching } = event;
      if (conversationId !== sourceConversationId) return;
      const state = setterForState(conversationId);
      if (!state) return;
      const previous = state.workspaceObservation;
      // UUIDs identify operations but do not order them. A delayed completion
      // cannot release another operation, nor can a late start revive its own.
      const sameOperation = operationId && operationId === previous?.operationId;
      if (switching && sameOperation && !state.workspaceSwitching) return;
      const ambiguous =
        !!(operationId || previous?.operationId) && !sameOperation && state.workspaceSwitching;
      applyToNamedConversation(conversationId, (s) => ({
        ...workspacePatch(s, ambiguous || switching, {
          order: nextWorkspaceOrder(),
          operationId: ambiguous ? null : operationId,
        }),
        queuedMessages: s.queuedMessages.map((message) =>
          message.conversationId === event.conversationId
            ? { ...message, requiresRetry: true }
            : message,
        ),
      }));
      // A missed start or out-of-order event needs a new read, even when
      // the workspace picker isn't mounted. Don't join a pre-event GET.
      if (ambiguous || (switching && !sameOperation && (operationId || previous?.operationId))) {
        void reconcileWorkspace(conversationId);
      }
      if (queryClient !== null) {
        void queryClient.invalidateQueries({
          queryKey: ["session-workspace", event.conversationId],
        });
        if (!event.switching) {
          void queryClient.invalidateQueries({
            predicate: (query) => query.queryKey[1] === event.conversationId,
          });
          void queryClient.invalidateQueries({ queryKey: ["session", event.conversationId] });
          void queryClient.invalidateQueries({ queryKey: ["chat-workbench-workspace"] });
          void queryClient.invalidateQueries({ queryKey: ["conversations"] });
        }
      }
      return;
    }
    case "session_turn_retry":
      applyToNamedConversation(event.conversationId, (s) => {
        if (
          s.sessionStatus !== "running" ||
          s.activeResponse?.state !== "streaming" ||
          s.activeResponse.responseId !== event.responseId ||
          s.interruptedResponseIds.includes(event.responseId)
        )
          return {};
        return { turnRetry: { responseId: event.responseId, reason: event.reason } };
      });
      return;
    case "session_status": {
      if (
        sourceConversationId &&
        sourceConversationId === event.conversationId &&
        (serverOwnsMessageQueue() ||
          (event.status !== "running" &&
            setterForState(sourceConversationId)?.isNativeTerminalSession))
      )
        void refreshServerQueue(sourceConversationId);
      // Captured BEFORE the patch below adopts event.responseId, so a
      // running/waiting status carrying an unseen id marks a new turn.
      const prevResponseId = useChatStore.getState().activeResponse?.responseId;
      // The status patch is conversation-scoped; the cache/query side effects
      // further down are deliberately NOT (they are keyed by explicit id, so a
      // sub-agent's status still refreshes its parent's rail).
      let staleTerminal = false;
      applyToNamedConversation(event.conversationId, (s) => {
        if (event.status === "running" && isSteerWrapper(s, event.responseId)) return {};
        if (
          event.responseId !== undefined &&
          s.activeResponse?.state === "streaming" &&
          s.activeResponse.responseId !== event.responseId &&
          (event.status === "idle" || event.status === "failed" || event.status === "waiting")
        ) {
          staleTerminal = true;
          return {};
        }
        const responseId = event.responseId ?? s.activeResponse?.responseId;
        if (event.responseId && event.status === "running") {
          selectedQueueTurn(event.conversationId, event.responseId);
        } else if (
          responseId &&
          (event.status === "idle" || event.status === "waiting" || event.status === "failed")
        ) {
          selectedQueueTurn(event.conversationId, responseId, true);
        }
        // Follow the current turn's status edge or the runner's unscoped edge.
        // The local send lifecycle settles separately below.
        const patch: Partial<ChatState> = {
          sessionStatus: event.status,
          turnRetry:
            event.status === "running" &&
            (event.responseId === undefined || event.responseId === s.turnRetry?.responseId)
              ? s.turnRetry
              : null,
          // Not sticky, unlike the background tally: every edge carries the
          // current reason (the runner re-attaches it to its own pane edges),
          // so an absent one means "no longer parked".
          blockedOn: event.blockedOn ?? null,
        };
        // The background-shell tally is STICKY. Only the Stop-hook-derived
        // status carries an authoritative count (the forwarder relabels its
        // `idle` to `waiting` and attaches `background_task_count`); the
        // PTY-activity watcher's running/idle edges carry none (`undefined`).
        // A claude-native turn that ends with shells still running emits, in
        // order: the Stop hook's `waiting`(+count), then — ~1s later, once the
        // pane quiesces — a bare PTY-activity `idle` (no count). If that
        // trailing `idle` reset the count the spinner would vanish a beat
        // after it appeared. So: an explicit count is authoritative (a Stop
        // hook's `0` clears it, so a finished shell drops the indicator on the
        // next turn end; a positive count sets it); `undefined` leaves it
        // untouched. A new `running` turn does NOT clear it — background shells
        // outlive turn boundaries, so the pill stays lit alongside the "Working…"
        // shimmer and the next Stop hook re-reports authoritatively. Only a
        // failure clears it (a dead session may never post another count to drop
        // a stale tally). Mirrors the server's `_publish_status`.
        if (event.backgroundTaskCount !== undefined) {
          patch.backgroundTaskCount = event.backgroundTaskCount;
          // Detail rides with the authoritative count on the same edge, so it
          // is authoritative too: a Stop hook that names its shells sets the
          // list; an older runner that sent count-only clears it to []. Keeps
          // the detail in lockstep with the number the pill shows.
          patch.backgroundTasks = event.backgroundTasks ?? [];
        } else if (event.status === "failed") {
          patch.backgroundTaskCount = 0;
          patch.backgroundTasks = [];
        }
        if (event.status === "failed" && s.blocks.some(isLiveProvisionalBlock)) {
          patch.blocks = s.blocks.map((block) =>
            isLiveProvisionalBlock(block) && block.type === "text_done" && block.previewInterrupted
              ? { ...block, previewInterrupted: false }
              : block,
          );
        }
        if (event.responseId !== undefined && event.status === "running") {
          patch.status = "streaming";
          patch.activeResponse = {
            responseId: event.responseId,
            state: "streaming",
            error: null,
          };
          // Blocks the reducer emitted before this edge named the turn
          // (codex opens reasoning ~2s earlier) carry no response id, so
          // they'd group into their own bubble beside the turn's own.
          // Attribute them to the turn they belong to. The turn also takes
          // over any "Compacting…" spinner still on screen.
          const attributed =
            adoptTrailingUnattributedBlocks(s.blocks, event.responseId) ?? s.blocks;
          const adopted = adoptCompactionSpinners(attributed, event.responseId) ?? attributed;
          if (adopted !== s.blocks) patch.blocks = adopted;
        }
        // The open turn this edge settles, whose spinner goes with it.
        let settledResponseId: string | null = null;
        // `waiting` is a TURN-END edge (the turn already finished; only
        // background work — background shells / sub-agents — outlives it). It
        // must finalize the local send lifecycle exactly like `idle`, NOT keep
        // it "streaming": the composer's send gate and "(queued)" placeholder
        // key off local `status`, so leaving it streaming would queue every new
        // message until the background work ends. The claude/cursor-native Stop
        // hook posts `waiting` WITH the ended turn's `response_id`, so it lands
        // here rather than via a bare PTY `idle`. `sessionStatus` stays
        // `waiting` (set above) and `backgroundTaskCount` is untouched, so the
        // "Working…" spinner and sidebar dot keep reflecting the background work.
        if (event.status === "idle" || event.status === "failed" || event.status === "waiting") {
          if (event.responseId !== undefined && s.activeResponse?.responseId === event.responseId) {
            // A repeated terminal for the old response cannot release a newly armed control.
            if (s.activeResponse.state === "streaming" || s.status !== "streaming") {
              patch.status = "idle";
            }
            if (s.activeResponse.state === "streaming") settledResponseId = event.responseId;
            if (s.activeResponse.state !== "cancelled") {
              patch.activeResponse = {
                responseId: event.responseId,
                state: event.status === "failed" ? "failed" : "completed",
                error: null,
                completedAt: Date.now(),
              };
            }
          } else {
            // Terminal edge without a matching response id. This is the
            // NORMAL turn-end shape for most emitters — the status file's
            // bare `idle` and orchestration teardown carry none — so a
            // still-streaming turn is finalized here rather than left
            // "streaming" forever (which hid the settled turn's "Worked for"
            // fold and Fork action until a reload re-derived lifecycle from
            // the snapshot). Every terminal edge that reaches this point is
            // now a real turn end: control signals (policy deny, compaction)
            // no longer publish status. A `cancelled` turn is preserved as-is.
            patch.status = "idle";
            if (s.activeResponse?.state === "streaming") {
              settledResponseId = s.activeResponse.responseId;
              patch.activeResponse = {
                ...s.activeResponse,
                state: event.status === "failed" ? "failed" : "completed",
                error: null,
                completedAt: Date.now(),
              };
            }
          }
          // Clear ALL pending user messages on terminal status. Any
          // message still pending when the session reaches idle was
          // either consumed (input.consumed event raced ahead) or
          // denied by policy (no input.consumed fires). In both
          // cases, keeping it in pendingUserMessages would leave a
          // dangling optimistic bubble in the transcript. (The
          // "Working…" indicator no longer reads this — it tracks
          // session.status directly — but the bubble cleanup still
          // matters.)
          //
          // EXCEPT native-terminal sessions (claude/codex-native): their
          // web message isn't persisted at POST time — it round-trips
          // through the vendor TUI and is reconciled by the transcript
          // forwarder's session.input.consumed event, which can arrive
          // AFTER a transient idle/failed (Claude cold-start on resume,
          // runner-relaunch status churn). Clearing here would drop the
          // optimistic bubble before its consumed event lands, leaving a
          // multi-second gap until the committed item re-renders. Native
          // pending bubbles are reconciled by that consumed event (+ the
          // server-side pending_inputs TTL), and native denials roll back
          // via the POST `denied` response — so the idle-clear is never
          // needed for them and only races the round-trip.
          //
          // A message that is still being sent, or that the agent has yet to
          // read, was neither consumed nor denied.
          if (!s.isNativeTerminalSession && s.pendingUserMessages.length > 0) {
            patch.pendingUserMessages = s.pendingUserMessages.filter(
              (message) =>
                message.inConversation ||
                (message.stableId !== undefined && inFlightSends.has(message.stableId)),
            );
          }
        }
        // Surface terminal-native failures carried only by session status.
        // Deduplicate repeated status edges for one response, but preserve the
        // same failure on later turns so each rejected prompt has a visible error.
        const statusError = event.error;
        const statusResponseId = event.responseId ?? s.activeResponse?.responseId ?? "";
        const hasMatchingStatusError =
          statusError != null &&
          s.blocks.some(
            (block) =>
              block.type === "error" &&
              block.ctx.responseId === statusResponseId &&
              block.code === statusError.code &&
              block.message === statusError.message,
          );
        if (event.status === "failed" && statusError != null && !hasMatchingStatusError) {
          const responseAgents = new Set(
            s.blocks.flatMap((block) =>
              event.responseId &&
              block.ctx.responseId === event.responseId &&
              (block.type === "response_start" ||
                block.type === "text_done" ||
                block.type === "tool_group" ||
                block.type === "reasoning_block") &&
              block.ctx.agent?.trim()
                ? [block.ctx.agent.trim()]
                : [],
            ),
          );
          const statusAgentName =
            responseAgents.size === 1 ? responseAgents.values().next().value : undefined;
          patch.blocks = [
            ...s.blocks,
            {
              type: "error",
              ctx: {
                agent: null,
                depth: 0,
                turn: 0,
                timestamp: 0,
                responseId: statusResponseId,
                itemId: null,
              },
              message: statusError.message,
              source: "",
              code: statusError.code,
              ...structuredErrorFields(statusError, statusAgentName),
            } satisfies ErrorBlock,
          ];
        }
        if (settledResponseId !== null) {
          const settled = withoutSettledCompactionSpinners(
            patch.blocks ?? s.blocks,
            settledResponseId,
          );
          if (settled !== null) patch.blocks = settled;
        }
        // A `runner_disconnected` card is an observation ("can't reach the
        // runner"), not a turn result: any live status edge from the runner
        // proves it is reachable again, so the stale card goes.
        if (event.status !== "failed") {
          const current = patch.blocks ?? s.blocks;
          const reachable = current.filter(
            (b) => !(b.type === "error" && b.code === "runner_disconnected"),
          );
          if (reachable.length !== current.length) patch.blocks = reachable;
        }
        return patch;
      });
      if (staleTerminal) return;
      // Refetch the snapshot at turn START too: the runner persists
      // turn-scoped labels (e.g. the cost advisor's `cost_control.plan`
      // verdict) before the harness runs, so the verdict can render
      // mid-turn instead of waiting for the idle/failed refetch below.
      // Once per turn: later running/waiting ticks repeat the responseId
      // the patch above adopted. `exact` spares the heavier
      // ["session", id, "items", ...] queries a mid-turn refetch.
      if (
        event.responseId !== undefined &&
        event.responseId !== prevResponseId &&
        (event.status === "running" || event.status === "waiting")
      ) {
        queryClient?.invalidateQueries({
          queryKey: ["session", event.conversationId],
          exact: true,
        });
      }
      // Patch the active session's row in the sidebar list cache so its
      // status badge flips in lockstep with this live SSE event, instead
      // of lagging up to one 4 s `useConversations` poll behind the
      // chat's "Working…" indicator — the exact desync users hit on a
      // claude-native session (chat clears/sets working instantly while
      // the sidebar dot stays stale).
      patchConversationStatusInCache(event.conversationId, event.status);
      // On turn completion, refresh the Agents-rail preview for this
      // conversation. A child (added agent) finishing a turn leaves a stale
      // last_message_preview in its parent's child-sessions list (the runner
      // can't read a claude-native reply from its in-process history), and the
      // root's own snapshot — which feeds the rail's "main" preview — goes
      // stale the same way. Invalidate the matching query so the fresh,
      // server-computed preview lands without a manual navigate-away.
      if (event.status === "idle" || event.status === "failed") {
        const snapshot = queryClient?.getQueryData<Session>(["session", event.conversationId]);
        if (snapshot?.parentSessionId) {
          // A child finished: refetch its parent's child list (coalesced) for
          // the row's fresh, server-computed preview.
          if (queryClient) scheduleChildListRefetch(queryClient, snapshot.parentSessionId);
        } else {
          // Root (or cold-cache) session: its own snapshot carries the
          // rail's "main" preview text.
          queryClient?.invalidateQueries({
            queryKey: ["session", event.conversationId],
          });
        }
      }
      // Draining the queue is level-triggered (a React effect calls
      // maybeFlushQueuedHead on every status/queue change), NOT edge-triggered
      // here — a single "flush on the idle event" is fragile: a message queued
      // just after the idle edge, or an SSE reconnect that replays state
      // without a fresh transition, would strand the queue forever.
      return;
    }
    case "startup_input_receipts_changed":
      if (sourceConversationId !== event.conversationId) return;
      applyToConversation({ hasStartupInputReceipts: true });
      refreshStartupInputReceipts(event.conversationId);
      if (serverOwnsMessageQueue()) void refreshServerQueue(event.conversationId);
      return;
    case "session_input_resolved":
      if (!sourceConversationId) return;
      if (event.deliveryState === "consumed") {
        takeOffShelf(sourceConversationId, [event.stableId]);
        markInputLifecycle("consumed", {
          conversationId: sourceConversationId,
          pendingId: event.pendingId,
          stableId: event.stableId,
        });
        acknowledgeSelectedQueueSend(sourceConversationId, [event.stableId]);
        applyToConversation((state) => ({
          blocks: withInputRead(state.blocks, event.stableId, true),
          pendingUserMessages: state.pendingUserMessages.filter(
            (pending) => !matchesSubmission(pending, event),
          ),
          recoveredMessages: state.recoveredMessages.filter(
            (row) => row.conversationId !== sourceConversationId || row.stableId !== event.stableId,
          ),
        }));
      }
      // An unread message leaves the chat in the same step that puts it on the shelf.
      void refreshServerQueue(sourceConversationId);
      return;
    case "session_input_consumed": {
      if (sourceConversationId) {
        refreshStartupInputReceipts(sourceConversationId);
      }
      const receiptId = event.data.settled_input_id ?? event.data.input_stable_id;
      if (sourceConversationId)
        takeOffShelf(
          sourceConversationId,
          [receiptId ?? event.itemId],
          ownSubmission(event.createdBy),
        );
      const recovered = useChatStore
        .getState()
        .recoveredMessages.find(
          (row) =>
            row.conversationId === sourceConversationId &&
            (typeof receiptId === "string"
              ? row.stableId === receiptId
              : row.stableId === event.itemId ||
                (!!event.clearedPendingId && row.pendingId === event.clearedPendingId)),
        );
      if (recovered) {
        useChatStore.setState((state) => ({
          recoveredMessages: state.recoveredMessages.filter((row) => row !== recovered),
        }));
      }
      if ((serverOwnsMessageQueue() || recovered) && sourceConversationId)
        void refreshServerQueue(sourceConversationId);
      if (readMessageCommunication(event.data.communication)) {
        const communication = readMessageCommunication(event.data.communication)!;
        const raw = event.data.content;
        const content = Array.isArray(raw)
          ? raw.filter(
              (block): block is MessageContentBlock =>
                typeof block === "object" &&
                block !== null &&
                ["input_text", "output_text", "input_image", "input_file"].includes(block.type),
            )
          : [];
        applyToConversation((state) => {
          const matchesReceipt = (pending: PendingUserMessage) =>
            pending.tempId === event.itemId ||
            pending.pendingId === event.itemId ||
            (!!event.clearedPendingId &&
              (pending.tempId === event.clearedPendingId ||
                pending.pendingId === event.clearedPendingId)) ||
            ((pending.communication?.message_id === event.itemId ||
              pending.communication?.message_id === communication.message_id) &&
              pending.communication !== undefined &&
              pending.communication.source_conversation_id ===
                communication.source_conversation_id &&
              pending.communication.destination_conversation_id ===
                communication.destination_conversation_id);
          const matched = state.pendingUserMessages.find(matchesReceipt);
          const committed = hasCommittedItem(state.blocks, event.itemId);
          const blocks = committed
            ? reconcileCommittedInput(state.blocks, event, matched, communication)
            : [
                ...state.blocks,
                {
                  ...committedUserBlock(
                    event.itemId,
                    preserveInputAttachments(content, matched?.content ?? null),
                    matched?.tempId,
                    event.createdBy ?? matched?.author,
                    matched?.createdAtS,
                    false,
                    isMetaInput(event),
                  ),
                  communication,
                },
              ];
          return {
            startupPending: false,
            pendingUserMessages: state.pendingUserMessages.filter(
              (pending) => !matchesReceipt(pending),
            ),
            blocks: reconcileQuestionBatches(
              blocks,
              sourceConversationId ?? state.conversationId ?? "",
            ),
          };
        });
        return;
      }
      // A framework wake carries its own occurrence receipt, independent of any composer POST.
      if (!event.awaitingAgent) {
        markInputLifecycle("consumed", {
          conversationId: sourceConversationId,
          pendingId: event.clearedPendingId ?? undefined,
          itemId: event.itemId,
        });
        if (sourceConversationId && event.itemType === "message")
          acknowledgeSelectedQueueSend(
            sourceConversationId,
            [event.itemId, event.data.settled_input_id],
            event.clearedPendingId,
          );
      }
      applyToConversation({ startupPending: false });
      // This committed item may be a send whose POST failed client-side —
      // its arrival proves that send was delivered, so retract the draft
      // before it (re)populates the composer with an already-sent prompt,
      // and drop the send's failure card.
      if (inFlightSends.has(event.itemId)) inFlightSends.set(event.itemId, true);
      const settledInputId = event.data.settled_input_id;
      applyToConversation((s) => {
        const committedIds = new Set([event.itemId]);
        // A late copy of an item already shown is not a new message.
        const content =
          typeof settledInputId === "string" || hasCommittedItem(s.blocks, event.itemId)
            ? null
            : userContentFromEvent(event);
        const blocks = withoutDeliveredSendFailureCards(
          s.blocks,
          committedIds,
          content === null ? [] : [messageContentText(content)],
        );
        return {
          ...retractDeliveredSendDraft(s, committedIds, "consumed"),
          ...(blocks === s.blocks ? {} : { blocks }),
        };
      });
      // Hidden meta inputs stay hidden — except a background-task wake,
      // which `userContentFromEvent` re-labels as a system marker.
      if (isMetaInput(event) && userContentFromEvent(event) === null) return;
      if (typeof settledInputId === "string" && settledInputId) {
        applyToConversation((s) => {
          const content = userContentFromEvent(event);
          if (content === null) return {};
          const blocks = hasCommittedItem(s.blocks, event.itemId)
            ? s.blocks.map((block) =>
                block.type === "user_message" && block.ctx.itemId === event.itemId
                  ? { ...block, settledInputId }
                  : block,
              )
            : [
                ...s.blocks,
                {
                  ...committedUserBlock(
                    event.itemId,
                    content,
                    undefined,
                    event.createdBy,
                    undefined,
                    isHumanAuthoredInput(event),
                  ),
                  settledInputId,
                },
              ];
          return reconcileExactPendingInputs(blocks, s);
        });
        return;
      }
      // Promote the matching optimistic bubble into committed history.
      // Three ways to find it, in order of precision:
      //   1. By id — the server tells us which pending-input entry this
      //      message drained (clearedPendingId = the FIFO-oldest entry's
      //      id), so we drop that exact bubble. Covers snapshot-hydrated
      //      bubbles and optimistic ones whose sender adopted the id.
      //   2. FIFO head — only a trusted human receipt may acknowledge a
      //      send whose POST has not returned its id yet. Native formatting
      //      can change the text; content never establishes authorship.
      //   3. No pending entry — render the event payload as a fresh
      //      committed bubble (TUI-typed message, marker, or another
      //      client).
      applyToConversation((s) => {
        const eventContent = userContentFromEvent(event);
        const pendingHeadIndex = s.pendingUserMessages.findIndex(
          (pending) => !pending.communication,
        );
        const pendingHead = s.pendingUserMessages[pendingHeadIndex];
        const canPromoteHead =
          !recovered &&
          !pendingHead?.sentMidTurn &&
          !event.data.input_stable_id &&
          isHumanAuthoredInput(event) &&
          !isMetaInput(event);
        // An older server's skip receipt names a `!cmd` bubble its shell input already
        // cleared: it owns no bubble, and the FIFO head belongs to a later message.
        const named = event.clearedPendingId;
        const settledShell =
          !!named &&
          s.settledShellInputs.some(
            (entry) =>
              entry.pendingId === named ||
              entry.tempId === named ||
              (!entry.pendingId &&
                eventContent !== null &&
                entry.contentKey === contentKeyOf(eventContent)),
          );
        const matchedIndex = s.pendingUserMessages.findIndex((pending) =>
          pendingInputIds(pending).some(
            (id) => id === named || id === event.itemId || id === event.data.input_stable_id,
          ),
        );
        if (hasCommittedItem(s.blocks, event.itemId)) {
          // The committed copy is already in `blocks` — the forwarder-mirrored
          // item beat this event through the stream, or a snapshot merge
          // inserted it. Still ack the optimistic bubble: returning without
          // dropping it strands a duplicate user bubble at the transcript tail.
          // Same precision order as below (named entry, then FIFO head), minus
          // the append.
          if (matchedIndex >= 0) {
            return {
              blocks: reconcileCommittedInput(s.blocks, event, s.pendingUserMessages[matchedIndex]),
              pendingUserMessages: s.pendingUserMessages.filter(
                (_, index) => index !== matchedIndex,
              ),
            };
          }
          const blocks = reconcileCommittedInput(
            s.blocks,
            event,
            recovered?.serverContent
              ? { tempId: recovered.queueId, content: recovered.serverContent }
              : undefined,
          );
          if (settledShell) return { blocks };
          if (
            !canPromoteHead ||
            s.blocks.some(
              (block) =>
                block.type === "user_message" &&
                block.ctx.itemId === event.itemId &&
                block.stableKey !== undefined,
            )
          )
            return { blocks };
          if (!pendingHead || pendingHead.initialDraft) return { blocks };
          return {
            blocks: reconcileCommittedInput(s.blocks, event, pendingHead),
            pendingUserMessages: s.pendingUserMessages.filter(
              (_, index) => index !== pendingHeadIndex,
            ),
          };
        }

        // 1. Promote the exact pending identity, preserving its known provenance.
        if (matchedIndex >= 0) {
          const matched = s.pendingUserMessages[matchedIndex]!;
          const content = committedContentFor(event, matched.content);
          if (content === null) return {};
          return {
            pendingUserMessages: s.pendingUserMessages.filter((_, index) => index !== matchedIndex),
            blocks: [
              ...s.blocks,
              committedUserBlock(
                event.itemId,
                content,
                matched.tempId,
                event.createdBy ?? matched.author,
                matched.createdAtS,
                isHumanAuthoredInput(event) || !matched.communication,
                isMetaInput(event),
                matched.communication,
              ),
            ],
          };
        }

        // 2. Trusted human receipt with no adopted id; never consume an unsent draft.
        const head =
          settledShell || !canPromoteHead || pendingHead?.initialDraft ? undefined : pendingHead;
        if (head) {
          const content = committedContentFor(event, head.content);
          if (content === null) return {};
          return {
            pendingUserMessages: s.pendingUserMessages.filter(
              (_, index) => index !== pendingHeadIndex,
            ),
            // stableKey = the popped optimistic bubble's temp id so the
            // promoted bubble keeps the same React key (no remount/flink).
            blocks: [
              ...s.blocks,
              committedUserBlock(
                event.itemId,
                content,
                head.tempId,
                event.createdBy ?? head.author,
                head.createdAtS,
                isHumanAuthoredInput(event),
                isMetaInput(event),
              ),
            ],
          };
        }

        // 3. Nothing pending (or a marker that owns no bubble) — render the
        //    event payload fresh.
        const content = recovered
          ? committedContentFor(event, recovered.serverContent ?? null)
          : eventContent;
        if (content === null) return {};
        return {
          blocks: [
            ...s.blocks,
            committedUserBlock(
              event.itemId,
              content,
              undefined,
              event.createdBy,
              undefined,
              isHumanAuthoredInput(event),
              isMetaInput(event),
            ),
          ],
        };
      });
      applyToConversation((s) => ({
        blocks: withInputRead(s.blocks, event.itemId, !event.awaitingAgent),
      }));
      return;
    }
    case "slash_command":
      // Claude-native: a `/skill-name` or surfaced CLI command typed
      // in the web composer round-trips through tmux → Claude TUI →
      // transcript → `external_conversation_item` (type=slash_command)
      // → `response.output_item.done`. The Triune server bypasses
      // persistence for these (no `session.input.consumed` fires),
      // so the optimistic bubble in `pendingUserMessages` would
      // otherwise linger next to the rendered SlashCommandBlock
      // until refresh. Pop the oldest command here to ack the local
      // send; observing clients and drafts still held locally cannot
      // acknowledge a send, so they just render the block. It says
      // nothing about ordinary messages the agent has yet to read.
      applyToConversation((s) => {
        const at = s.pendingUserMessages.findIndex(
          (pending) =>
            !pending.communication &&
            messageContentText(pending.content).trimStart().startsWith("/"),
        );
        if (at < 0 || s.pendingUserMessages[at]?.initialDraft) return {};
        return { pendingUserMessages: s.pendingUserMessages.filter((_, index) => index !== at) };
      });
      return;
    case "terminal_command": {
      // Shell inputs have no consumed receipt; remove only the matching sent bubble.
      const command = event.kind === "input" ? event.input : null;
      if (command === null) return;
      applyToConversation((s) => {
        if (s.settledShellInputs.some((entry) => entry.itemId === event.itemId)) return {};
        const at = s.pendingUserMessages.findIndex(
          (p) => !p.communication && isShellCommandBubble(p, command),
        );
        const popped = s.pendingUserMessages[at];
        return {
          pendingUserMessages: popped
            ? [...s.pendingUserMessages.slice(0, at), ...s.pendingUserMessages.slice(at + 1)]
            : s.pendingUserMessages,
          settledShellInputs: [
            ...s.settledShellInputs,
            {
              itemId: event.itemId,
              tempId: popped?.tempId,
              pendingId: popped?.pendingId,
              contentKey: popped ? contentKeyOf(popped.content) : undefined,
            },
          ].slice(-MAX_SETTLED_SHELL_INPUTS),
        };
      });
      return;
    }
    case "session_interrupted":
      // Explicit user-cancel signal. Distinguishes "interrupted by
      // user action" from the generic `response.incomplete` that
      // the responses-API path emits. Sets the active response's
      // state to `cancelled`; the response_end branch of the pump
      // becomes a no-op when it sees the existing terminal state.
      if (event.responseId !== undefined) {
        const interruptedResponseId = event.responseId;
        applyToConversation((s) => {
          return {
            interruptedResponseIds: s.interruptedResponseIds.includes(interruptedResponseId)
              ? s.interruptedResponseIds
              : [...s.interruptedResponseIds, interruptedResponseId],
            blocks: s.blocks.map((block) => {
              if (
                block.type !== "elicitation" ||
                block.phase !== "question_receipt" ||
                block.response?.action !== "decline" ||
                block.targetSessionId !== sourceConversationId
              )
                return block;
              const source = block.response["_meta"]?.question_submission;
              if (!source || typeof source !== "object" || Array.isArray(source)) return block;
              const identity = source as Record<string, unknown>;
              if (
                identity.session_id !== sourceConversationId ||
                typeof identity.thread_id !== "string" ||
                typeof identity.turn_id !== "string" ||
                interruptedResponseId !== `codex_${identity.turn_id}`
              )
                return block;
              // Reloaded requests have a synthetic context until their native turn is known.
              return { ...block, ctx: { ...block.ctx, responseId: interruptedResponseId } };
            }),
          };
        });
      }
      finalizeCurrentActive("cancelled", event.responseId, sourceConversationId);
      if (sourceConversationId && setterForState(sourceConversationId)?.isNativeTerminalSession)
        void refreshServerQueue(sourceConversationId);
      // Stopping the turn stops its compaction, and the idle that follows a
      // native stop may name no turn, so the stop itself retires the spinner.
      applyToConversation((s) => {
        const stopped = event.responseId ?? s.activeResponse?.responseId;
        const blocks = stopped ? withoutSettledCompactionSpinners(s.blocks, stopped) : null;
        return blocks === null ? {} : { blocks };
      });
      return;
    case "session_created":
      // A side chat the user asked for (via `/side`, the `+` tray, or the rail's
      // "+"): open it as a soft tab in the main chat's Workspace rail — the user
      // stays in the main conversation, the side chat streams beside it. Guarded
      // on `awaitingSideChatFor` so an agent-spawned sub-agent never opens a tab.
      useChatStore.setState((s) => {
        if (!event.childSessionId || s.awaitingSideChatFor !== event.conversationId) return {};
        // Open on the user's explicit side-chat latch: they just asked for a
        // side chat on THIS parent, so the child arriving under it is the one to
        // open. (A concurrent ordinary sub-agent under the same parent could in
        // theory be opened instead — a known, narrow edge; the latch is armed
        // only by an explicit side-chat request, so it is rare in practice.)
        return {
          awaitingSideChatFor: null,
          sideChatToOpen: { childId: event.childSessionId, parentId: event.conversationId },
        };
      });
      // Sub-agent spawn signal: the event names the child but not its row,
      // so refetch the parent's list (coalesced) to render the new child.
      if (event.conversationId && queryClient) {
        scheduleChildListRefetch(queryClient, event.conversationId);
      }
      return;
    case "session_superseded":
      // Keep the successor with its originating conversation; background panes wait for focus.
      applyToNamedConversation(event.conversationId, {
        ...(event.targetConversationId !== event.conversationId
          ? { redirectToConversationId: event.targetConversationId }
          : {}),
        pendingUserMessages: [],
      });
      return;
    case "session_btw_sidechat":
      // Transient /btw sidechat overlay: show the question + answer in a
      // dismissable panel. Guard on active conversation so late events from
      // switched-away streams don't hijack the UI. Clear pendingUserMessages
      // and activeResponse (mirroring superseded behavior) to reset state.
      applyToNamedConversation(event.conversationId, {
        btwSidechat: {
          question: event.question,
          answer: event.answer,
          truncated: event.truncated,
        },
        pendingUserMessages: [],
        activeResponse: null,
      });
      return;
    case "session_resource_created":
      if (event.resource.type === "terminal") {
        applyTerminalCreated(event.resource as unknown as Record<string, unknown>);
      }
      return;
    case "session_resource_deleted":
      if (event.resourceType === "terminal") {
        applyTerminalDeleted(event.sessionId, event.resourceId);
      }
      return;
    case "session_child_session_updated":
      // Child status delta pushed to the parent stream — patch the
      // child-sessions cache in place (no refetch). Also covers the
      // snapshot-on-connect frames, which reuse this event shape.
      applyChildSessionUpdated(event.conversationId, event.childSessionId, event.child);
      // A claude-native child's turn-complete delta carries busy=false but no
      // last_message_preview (its reply lives in the tmux pane, not the
      // runner's in-process history). Refetch the parent's child list so the
      // server-computed preview lands instead of staying stale.
      if (
        queryClient &&
        event.child.busy === false &&
        (event.child.last_message_preview === undefined ||
          event.child.current_task_status === "failed")
      ) {
        scheduleChildListRefetch(queryClient, event.conversationId);
      }
      return;
    case "session_changed_files_invalidated":
      // Coarse "something changed" signal. Coalesce bursts into one
      // filesystem refresh; active expanded directories refetch too.
      scheduleWorkspaceFilesystemInvalidation(event.sessionId);
      return;
    case "session_terminal_activity":
      // Runner-determined PTY-output pulse — drives the "active" badge
      // for any terminal without a client attach.
      useTerminalActivityStore.getState().pulse(event.terminalId);
      return;
    case "session_model_options":
      // A runner-owned native model catalog just resolved. Refetch the
      // cache-warmed snapshot so the picker uses the authoritative options.
      void refetchRunnerBackedSessionState(event.conversationId, {
        modelOptionsResolved: true,
      });
      return;
    case "tool_result":
      // Tool results are not a reliable correlation signal for
      // approval cards. In Codex and native harnesses, multiple
      // elicitations can be pending at once while the tool result
      // event carries only a call id, not the elicitation id. The
      // server publishes ``response.elicitation_resolved`` with the
      // exact id when an approval is answered elsewhere; only that
      // event is allowed to flip a pending card to "Resolved
      // elsewhere".
      return;
    case "elicitation_request":
      if (sourceConversationId) {
        const entry = conversationRegistry.peek(sourceConversationId);
        if (entry) resolvedElicitations.get(entry)?.delete(event.elicitationId);
      }
      return;
    case "elicitation_resolved":
      // An expired native attempt can recover via a later snapshot.
      if (sourceConversationId && event.reason !== "unanswered") {
        const entry = conversationRegistry.peek(sourceConversationId);
        if (entry) {
          const resolved = resolvedElicitations.get(entry) ?? new Set<string>();
          resolved.add(event.elicitationId);
          resolvedElicitations.set(entry, resolved);
        }
      }
      // Match by id, not first-pending — the `pending` guard keeps
      // a user-delivered verdict from being overwritten by a later
      // duplicate-resolve.
      applyToConversation((s) => {
        const matchIdx = s.blocks.findIndex(
          (b) =>
            b.type === "elicitation" &&
            b.elicitationId === event.elicitationId &&
            !b.nativeDeliveryResolved &&
            (b.status === "pending" ||
              b.response?.reason === "unavailable" ||
              canSettleQuestion(b, event) ||
              Boolean(b.nativeDelivery)),
        );
        if (matchIdx === -1) return {};
        const target = s.blocks[matchIdx] as ElicitationBlock;
        const updated: ElicitationBlock = {
          ...target,
          status: "responded",
          ...(target.nativeDelivery
            ? { nativeDeliveryResolved: event.reason !== "unanswered" }
            : {}),
          // Carry the verdict when the event delivers one so an approval
          // answered on another surface reads "Approved"/"Rejected";
          // fall back to the neutral pill only when it is truly unknown.
          // "unanswered" refines that pill: nobody answered before the
          // agent stopped waiting, so the card can say what to do next.
          response: {
            action: event.action ?? "auto_resolved",
            ...(event.reason ? { reason: event.reason } : {}),
          },
        };
        if (
          event.action === "accept" &&
          target.response?.action === "accept" &&
          target.targetSessionId &&
          target.targetSessionId !== sourceConversationId &&
          target.askUserQuestion &&
          isCodexElicitation(target)
        )
          acceptedQuestionMirrors.set(target.response, updated);
        return {
          blocks: [...s.blocks.slice(0, matchIdx), updated, ...s.blocks.slice(matchIdx + 1)],
        };
      });
      return;
  }
}

/**
 * Patch the active session's row in the sidebar conversations cache so
 * its status badge tracks the live ``session.status`` SSE event instead
 * of lagging up to one ``useConversations`` poll (4 s) behind the chat's
 * "Working…" indicator.
 *
 * Mirrors the server's list-status collapse (``GET /v1/sessions`` in
 * ``sessions.py``): ``running``/``waiting`` → ``"running"``, ``failed``
 * → ``"failed"``, ``idle`` → ``"idle"``. The next list poll re-confirms
 * the same value — the server's ``_session_status_cache`` was written by
 * the same event — so this never fights the poller. Only the active
 * session has a bound stream, so only its row updates live; other rows
 * still reconcile on the poll, which is exactly the badge the user
 * compares against the open chat.
 *
 * No-ops (returns the cached reference unchanged) when the row is absent
 * or already shows the target status, so repeated ``running`` ticks
 * don't churn the sidebar.
 */
function patchConversationStatusInCache(
  conversationId: string,
  sessionStatus: SessionStatus,
): void {
  if (queryClient === null) return;
  // Background shells outliving a turn do NOT light the row: the server
  // delivers that turn-end as `idle` (it takes a new message right away), and
  // the in-chat indicator still reports the shells from the tally.
  const working = sessionStatus === "running" || sessionStatus === "waiting";
  const listStatus: NonNullable<Conversation["status"]> =
    sessionStatus === "failed" ? "failed" : working ? "running" : "idle";
  queryClient.setQueriesData<InfiniteData<ConversationsPage>>(
    { queryKey: ["conversations"] },
    (data) => {
      if (!data) return data;
      let mutated = false;
      const pages = data.pages.map((page) => {
        const idx = page.data.findIndex((c) => c.id === conversationId);
        if (idx === -1 || page.data[idx].status === listStatus) return page;
        mutated = true;
        const nextData = [...page.data];
        nextData[idx] = { ...nextData[idx], status: listStatus };
        return { ...page, data: nextData };
      });
      return mutated ? { ...data, pages } : data;
    },
  );
}

/**
 * Patch the terminals query cache to include a newly-created terminal.
 *
 * Initializes the cache when cold (``undefined``) rather than skipping:
 * snapshot-on-connect emits a ``session.resource.created`` for every
 * currently-running terminal, so the baseline the old skip was guarding
 * against now arrives over the stream. Seeding here is what lets the
 * terminal count update live even when no ``useTerminals`` is mounted
 * (e.g. the panel is closed) — otherwise the count only moved on the
 * response-end refetch (turn boundary). Idempotent by id.
 */
function applyTerminalCreated(resource: Record<string, unknown>): void {
  const sessionId = resource.session_id;
  if (typeof sessionId !== "string" || !sessionId) return;
  const info = terminalInfoFromResource(resource);
  if (info === null) return;
  if (queryClient === null) return;
  const key = terminalsQueryKey(sessionId);
  const current = queryClient.getQueryData<TerminalInfo[]>(key) ?? [];
  if (current.some((t) => t.id === info.id)) return;
  queryClient.setQueryData<TerminalInfo[]>(key, [...current, info]);
}

/**
 * Patch the terminals query cache to drop a deleted terminal.
 *
 * Idempotent: a delete for an unknown id is a no-op.
 */
function applyTerminalDeleted(sessionId: string, resourceId: string): void {
  if (queryClient === null) return;
  const key = terminalsQueryKey(sessionId);
  const current = queryClient.getQueryData<TerminalInfo[]>(key);
  if (current === undefined) return;
  const next = current.filter((t) => t.id !== resourceId);
  if (next.length === current.length) return;
  queryClient.setQueryData<TerminalInfo[]>(key, next);
}

/**
 * Upsert-with-merge a child session into the parent's query cache.
 *
 * The event payload is a PARTIAL ``ChildSessionInfo``: snapshot-on-connect
 * carries the full summary, but live runner deltas carry only what
 * changed (a status delta omits ``last_message_preview``; a preview delta
 * carries only it). So we overlay *present* fields onto the existing row
 * (a status flip keeps the preview, a preview update keeps busy/status),
 * and insert from present fields when the child isn't cached yet. Cold
 * cache (parent not viewed since reload) is a no-op — the eventual
 * ``useChildSessions`` mount pulls a fresh list.
 */
function applyChildSessionUpdated(
  parentId: string,
  childId: string,
  child: Record<string, unknown>,
): void {
  if (queryClient === null) return;
  const key = childSessionsQueryKey(parentId);
  // Initialize a cold cache rather than skipping: snapshot-on-connect
  // sends full child rows over the stream, so seeding here lets child
  // status/preview update live even when no useChildSessions is mounted.
  const current = queryClient.getQueryData<ChildSessionInfo[]>(key) ?? [];

  // Build a patch from only the fields PRESENT in the payload (undefined
  // = "not in this delta, leave as-is"); explicit null is a real value.
  const patch: Partial<ChildSessionInfo> = {};
  const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const strRecordOrEmpty = (v: unknown): Record<string, string> =>
    v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v).filter(
            (entry): entry is [string, string] =>
              typeof entry[0] === "string" && typeof entry[1] === "string",
          ),
        )
      : {};
  const errorOrNull = (v: unknown): ChildSessionInfo["last_task_error"] => {
    if (!v || typeof v !== "object") return null;
    const record = v as Record<string, unknown>;
    if (typeof record.code !== "string" || typeof record.message !== "string") return null;
    if (!record.code || !record.message) return null;
    return { code: record.code, message: record.message };
  };
  const cached = current.find((row) => row.id === childId);
  if (typeof child.updated_at === "number") {
    if (cached?.updated_at !== undefined && child.updated_at < cached.updated_at) return;
    patch.updated_at = child.updated_at;
  }
  if (child.title !== undefined) patch.title = strOrNull(child.title);
  if (child.tool !== undefined) patch.tool = strOrNull(child.tool);
  if (child.session_name !== undefined) patch.session_name = strOrNull(child.session_name);
  if (child.task_summary !== undefined) patch.task_summary = strOrNull(child.task_summary);
  if (child.labels !== undefined) patch.labels = strRecordOrEmpty(child.labels);
  if (child.current_task_status !== undefined)
    patch.current_task_status = strOrNull(child.current_task_status);
  if (
    child.busy === true ||
    ["launching", "running", "queued", "in_progress"].includes(patch.current_task_status ?? "")
  ) {
    if (cached?.last_task_error) patch.last_task_error = null;
    if (cached?.failure_dispatch_id) patch.failure_dispatch_id = null;
    if (cached?.failure_report_confirmed) patch.failure_report_confirmed = false;
  }
  if (child.last_task_error !== undefined)
    patch.last_task_error = errorOrNull(child.last_task_error);
  if (child.agent_name !== undefined) patch.agent_name = strOrNull(child.agent_name);
  if (child.failure_dispatch_id !== undefined)
    patch.failure_dispatch_id = strOrNull(child.failure_dispatch_id);
  if (child.failure_report_confirmed !== undefined)
    patch.failure_report_confirmed = child.failure_report_confirmed === true;
  if (child.busy !== undefined) patch.busy = child.busy === true;
  if (child.last_message_preview !== undefined)
    patch.last_message_preview = strOrNull(child.last_message_preview);
  if (child.pending_elicitations_count !== undefined)
    patch.pending_elicitations_count =
      typeof child.pending_elicitations_count === "number" ? child.pending_elicitations_count : 0;

  const idx = current.findIndex((c) => c.id === childId);
  if (idx === -1) {
    // Insert: absent fields default (null / not-busy) until a fuller
    // update (snapshot/refetch) fills them in.
    const inserted: ChildSessionInfo = {
      id: childId,
      updated_at: patch.updated_at,
      title: patch.title ?? null,
      task_summary: patch.task_summary ?? null,
      tool: patch.tool ?? null,
      session_name: patch.session_name ?? null,
      labels: patch.labels ?? {},
      current_task_status: patch.current_task_status ?? null,
      last_task_error: patch.last_task_error ?? null,
      agent_name: patch.agent_name,
      failure_dispatch_id: patch.failure_dispatch_id,
      failure_report_confirmed: patch.failure_report_confirmed,
      busy: patch.busy ?? false,
      last_message_preview: patch.last_message_preview ?? null,
      pending_elicitations_count: patch.pending_elicitations_count ?? 0,
    };
    queryClient.setQueryData<ChildSessionInfo[]>(key, [inserted, ...current]);
    return;
  }
  const next = [...current];
  next[idx] = { ...current[idx], ...patch };
  queryClient.setQueryData<ChildSessionInfo[]>(key, next);
}

/**
 * Apply `session.*` side effects for each event, then pass it through.
 *
 * `conversationId` is the stream's own conversation — the only reliable routing
 * key, since several events carry no id in their payload. It also keys the raw
 * SSE debug log the execution-logs panel reads.
 */
async function* tapSessionEvents(
  events: AsyncIterable<StreamEvent>,
  conversationId: string,
  onElicitationResolved?: (event: Extract<StreamEvent, { type: "elicitation_resolved" }>) => void,
  beforeEvent?: (event: StreamEvent) => void | boolean,
): AsyncIterable<StreamEvent> {
  for await (const event of events) {
    if (!isConversationDisposed(conversationId)) {
      streamEventRevisions.set(conversationId, (streamEventRevisions.get(conversationId) ?? 0) + 1);
    }
    if (beforeEvent?.(event) === false) {
      pushSseEvent(conversationId, event);
      continue;
    }
    handleSessionEvent(event, conversationId);
    if (event.type === "elicitation_resolved") {
      onElicitationResolved?.(event);
    }
    pushSseEvent(conversationId, event);
    yield event;
  }
}

/**
 * Force a conversation's `activeResponse` into a terminal state without
 * needing a closure-scoped setter. Mirrors `finalizeActive` but works from the
 * module-scope `handleSessionEvent` boundary.
 *
 * :param conversationId: the conversation whose stream reported this, or
 *     ``null`` to target whichever is active. `activeResponse` is
 *     conversation-scoped, so this lands on that conversation's entry —
 *     a background interrupt settles its OWN turn and leaves the visible
 *     one alone.
 */
function finalizeCurrentActive(
  state: ActiveResponse["state"],
  responseIdOverride?: string,
  conversationId?: string | null,
): void {
  const target = conversationId ?? useChatStore.getState().conversationId;
  setterFor(target)((s) => {
    if (s.activeResponse === null && responseIdOverride === undefined) return {};
    if (
      responseIdOverride !== undefined &&
      s.activeResponse !== null &&
      s.activeResponse.responseId !== responseIdOverride
    )
      return {};
    const responseId = s.activeResponse?.responseId ?? responseIdOverride ?? "";
    return {
      activeResponse: { responseId, state, error: null, completedAt: Date.now() },
      ...(s.turnRetry?.responseId === responseId ? { turnRetry: null } : {}),
      // A cancelled live turn releases its latch; a newly armed send keeps its own.
      ...(s.activeResponse?.state === "streaming" ? { status: "idle", sendLatchedAt: null } : {}),
    };
  });
}

/**
 * Move `activeResponse` to a terminal state. The matching assistant
 * bubble keeps showing the cancelled / failed marker until the next
 * send clears it (`send` nulls `activeResponse` at the start of each
 * new send).
 *
 * `responseIdOverride` is used by error paths when activeResponse's
 * `responseId` was never populated (e.g. send threw before any
 * response.created fired). Pass `null` to leave the value untouched.
 */
function finalizeActive(
  set: Setter,
  state: ActiveResponse["state"],
  error: string | null,
  responseIdOverride?: string | null,
): void {
  set((s) => {
    if (s.activeResponse === null && !responseIdOverride) return {};
    const responseId = s.activeResponse?.responseId ?? responseIdOverride ?? "";
    return {
      activeResponse: { responseId, state, error, completedAt: Date.now() },
    };
  });
}

const STREAM_UNAVAILABLE_CODE = "stream_unavailable";

/** Fail the active turn and surface one fallback when no bubble can show it. */
function failUnavailableStream(set: Setter, error: string, message?: string): void {
  set((s) => {
    const activeResponse =
      s.activeResponse === null
        ? null
        : {
            ...s.activeResponse,
            state: "failed" as const,
            error: message ?? error,
            completedAt: Date.now(),
          };
    const blocks = s.blocks.filter(
      (block) => block.type !== "error" || block.code !== STREAM_UNAVAILABLE_CODE,
    );
    const hasVisibleFailure =
      activeResponse !== null &&
      buildBubbles(blocks, activeResponse).some(
        (bubble) => bubble.kind === "assistant" && bubble.responseId === activeResponse.responseId,
      );
    if (hasVisibleFailure) {
      return blocks.length === s.blocks.length ? { activeResponse } : { activeResponse, blocks };
    }
    return {
      ...(activeResponse !== null ? { activeResponse } : {}),
      blocks: [
        ...blocks,
        makeClientErrorBlock(
          message ??
            "The live connection to the assistant is unavailable. Reload the page to reconnect.",
          STREAM_UNAVAILABLE_CODE,
        ),
      ],
    };
  });
}

// Mirrors the server's ErrorCode.RUNNER_UNAVAILABLE (triune/errors.py) —
// the 503 returned by POST /events when a host-bound runner never connects
// within the connect-grace + relaunch window.
const RUNNER_UNAVAILABLE_CODE = "runner_unavailable";

// Replace only the server's no-context fallback; preserve phase-specific detail.
const RUNNER_UNAVAILABLE_TERSE_MESSAGE = "No runner bound for session";

/**
 * Turn a thrown send failure into user-facing banner text + a code.
 *
 * Keep the runner-unavailable code and any phase-specific detail. Replace
 * only the server's no-context message with friendly copy.
 */
function describeSendFailure(err: unknown): { message: string; code: string } {
  if (err instanceof ApiError && err.code === RUNNER_UNAVAILABLE_CODE) {
    const informative = err.message && err.message !== RUNNER_UNAVAILABLE_TERSE_MESSAGE;
    return {
      message: informative
        ? err.message
        : "The runner didn't come online in time. Please try again.",
      code: RUNNER_UNAVAILABLE_CODE,
    };
  }
  if (err instanceof ApiError) {
    return { message: err.message, code: err.code ?? "" };
  }
  return { message: err instanceof Error ? err.message : String(err), code: "" };
}

/**
 * A client-only {@link ErrorBlock} for a send that failed before any turn
 * started (so no server `response.error` / `last_task_error` will ever
 * render it). Ephemeral — it lives only in `blocks` and is dropped on the
 * next `switchTo` / rebind, matching the transient nature of the failure.
 */
function makeClientErrorBlock(message: string, code: string): ErrorBlock {
  return {
    type: "error",
    ctx: { agent: null, depth: 0, turn: 0, timestamp: 0, responseId: "", itemId: null },
    message,
    source: "",
    code,
  };
}
