// Modified for Triune.
import { useCallback, useSyncExternalStore } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import type { Conversation } from "./useConversations";
import { itemsToBlocks } from "@/lib/itemsToBlocks";
import {
  latestActivityErrorState,
  latestActivityErrorWindow,
  type LatestSessionError,
} from "@/lib/sessionError";
import { fetchSessionItemsPage, type SessionItemsPage } from "@/lib/sessionsApi";
import { isStaleCursorError } from "@/lib/staleCursor";
import { isTempConvId } from "@/lib/tempConversationId";
import { conversationRegistry, type ConversationEntry } from "@/store/conversationRegistry";

type ErrorConversation = Pick<
  Conversation,
  "id" | "updated_at" | "status" | "pending_elicitations_count" | "provisional" | "host_online"
> & { latest_error?: LatestSessionError | "clear" | "unknown" | null };

// A change to updated_at, status or host_online keys a new tail read. Drop the
// superseded ones quickly but keep reusing the cache across a short remount.
const SESSION_ERROR_GC_MS = 30_000;

type LiveErrorEvidence = Pick<ErrorConversation, "updated_at" | "status" | "latest_error"> & {
  blocks: ReturnType<ConversationEntry["getState"]>["blocks"];
  generation: number;
  invalidated: boolean;
};
const observedErrors = new WeakMap<ConversationEntry, LiveErrorEvidence>();

function errorQueryKey(c: ErrorConversation) {
  return [
    "session-latest-error",
    c.id,
    c.updated_at,
    c.status,
    c.host_online,
    ...(c.latest_error === undefined ? [] : [c.latest_error]),
  ] as const;
}

function rememberLiveEvidence(c: ErrorConversation) {
  const entry = conversationRegistry.peek(c.id);
  const state = entry?.getState();
  if (!entry || entry.disposed || !state) return false;
  const previous = observedErrors.get(entry);
  if (c.status === "running" || c.pending_elicitations_count) {
    // Both sides of a short turn can share the same updated_at second.
    if (!previous || previous.invalidated) return false;
    previous.invalidated = true;
    return true;
  }
  if (
    state.abortController?.signal.aborted !== false ||
    state.loadingConversation ||
    state.conversationLoadError !== null ||
    state.status === "streaming" ||
    state.sessionStatus === "running" ||
    state.sessionStatus === "waiting" ||
    state.terminalPending
  )
    return false;
  // A list/status refresh alone is not evidence that the retained items
  // caught up. Let a committed item or a new history window advance it.
  if (previous?.blocks === state.blocks && previous.generation === state.historyGeneration)
    return false;
  observedErrors.set(entry, {
    blocks: state.blocks,
    generation: state.historyGeneration,
    updated_at: c.updated_at,
    status: c.status,
    latest_error: c.latest_error,
    invalidated: false,
  });
  return false;
}

// Leave connections available for navigation and the existing chat streams.
let activeReads = 0;
const waitingReads: (() => void)[] = [];

async function fetchLatestError(
  id: string,
  hostOnline: boolean | null | undefined,
  signal: AbortSignal,
): Promise<LatestSessionError | null> {
  await new Promise<void>((resolve) => {
    if (activeReads < 2) {
      activeReads += 1;
      resolve();
    } else {
      waitingReads.push(resolve);
    }
  });
  try {
    signal.throwIfAborted();
    const page = await fetchSessionItemsPage(id, { limit: 1, signal });
    const latest = latestActivityErrorWindow(itemsToBlocks(page.items), hostOnline);
    const needsOlderBoundary =
      (latest.state === "disconnected" || latest.state === "recovered_disconnect") &&
      !latest.boundaryResolved;
    if ((latest.state !== undefined && !needsOlderBoundary) || !page.hasMore) {
      return latest.state ?? null;
    }
    // A hidden metadata item may trail the last visible message, and a runner
    // disconnect may trail a genuine fault in the same response. Bound the
    // fallback instead of hydrating a whole transcript just for its badge.
    let older: SessionItemsPage;
    try {
      older = await fetchSessionItemsPage(id, {
        olderThan: page.items[0]?.id,
        limit: 8,
        signal,
      });
    } catch (err) {
      // The item this badge read anchored on was deleted between requests. A
      // disconnect boundary is unknowable now, so retain a conservative fault.
      if (isStaleCursorError(err)) return needsOlderBoundary ? "error" : null;
      const aborted = signal.aborted || (err instanceof Error && err.name === "AbortError");
      if (needsOlderBoundary && !aborted) return "error";
      throw err;
    }
    const combined = latestActivityErrorWindow(
      itemsToBlocks([...older.items, ...page.items]),
      hostOnline,
    );
    if (
      older.hasMore &&
      !combined.boundaryResolved &&
      (combined.state === "disconnected" || combined.state === "recovered_disconnect")
    ) {
      return "error";
    }
    return combined.state ?? null;
  } finally {
    const next = waitingReads.shift();
    if (next) next();
    else activeReads -= 1;
  }
}

function liveError(
  conversation: ErrorConversation,
  requireLoaded = false,
): LatestSessionError | null | undefined {
  const entry = conversationRegistry.peek(conversation.id);
  if (!entry || entry.disposed) return undefined;
  const state = entry.getState();
  if (state.conversationLoadError !== null) return undefined;
  // The initial history request will supply the latest message. Wait for it
  // even before the stream controller is installed, without a second read.
  if (state.loadingConversation) return requireLoaded ? undefined : null;
  const evidence = observedErrors.get(entry);
  if (
    state.abortController?.signal.aborted === false &&
    (state.status === "streaming" || state.terminalPending) &&
    (!evidence?.invalidated || conversation.status === "running")
  )
    return null;
  const current =
    evidence?.blocks === state.blocks &&
    !evidence.invalidated &&
    evidence.generation === state.historyGeneration &&
    evidence.updated_at === conversation.updated_at &&
    evidence.status === conversation.status &&
    evidence.latest_error === conversation.latest_error;
  if (state.abortController === null) {
    if (!current || conversationRegistry.isVisible(conversation.id)) return undefined;
  } else if (state.abortController.signal.aborted || (evidence && !current)) {
    return undefined;
  }
  return latestActivityErrorState(state.blocks, conversation.host_online) ?? null;
}

/** Reuse live transcripts; unopened rows share a cached, bounded tail read. */
export function useSessionErrorStates(
  conversations: readonly ErrorConversation[],
): (LatestSessionError | null)[];
export function useSessionErrorStates(
  conversations: readonly ErrorConversation[],
  options: { fetchMissing: false },
): (LatestSessionError | null | undefined)[];
export function useSessionErrorStates(
  conversations: readonly ErrorConversation[],
  { fetchMissing = true }: { fetchMissing?: boolean } = {},
): (LatestSessionError | null | undefined)[] {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (notify: () => void) => {
      const ids = new Set(conversations.map((c) => c.id));
      const invalidate = (id: string) =>
        void queryClient.invalidateQueries({
          queryKey: ["session-latest-error", id],
          refetchType: "none",
        });
      const changed = (id: string) => {
        if (!ids.has(id)) return;
        const conversation = conversations.find((candidate) => candidate.id === id);
        if (!conversation) return;
        const observedBusy = rememberLiveEvidence(conversation);
        if (observedBusy || liveError(conversation) === undefined) {
          // A disposed/dead stream may have superseded a cached tail while
          // live. Revalidate before relying on that old cache again.
          invalidate(id);
        }
        notify();
      };
      for (const conversation of conversations) {
        if (rememberLiveEvidence(conversation)) invalidate(conversation.id);
      }
      const unsubscribe = conversationRegistry.subscribe(changed);
      const unsubscribeDisposed = conversationRegistry.subscribeDisposed(changed);
      const unsubscribeCache = !fetchMissing
        ? queryClient.getQueryCache().subscribe((event) => {
            const [key, id] = event.query.queryKey;
            if (key === "session-latest-error" && typeof id === "string" && ids.has(id)) notify();
          })
        : () => {};
      return () => {
        unsubscribe();
        unsubscribeDisposed();
        unsubscribeCache();
      };
    },
    [conversations, queryClient, fetchMissing],
  );
  // A primitive snapshot only notifies React when an error actually changes,
  // not on every streamed token or unrelated chat-store update.
  const getSnapshot = useCallback(
    () =>
      conversations
        .map((c) => {
          const live = liveError(c, !fetchMissing);
          const cached = !fetchMissing
            ? queryClient.getQueryState<LatestSessionError | null>(errorQueryKey(c))
            : undefined;
          const error =
            live === undefined && !fetchMissing
              ? cached?.isInvalidated
                ? undefined
                : cached?.data
              : live;
          if (error === undefined) return "?";
          if (error === "error") return "e";
          if (error === "disconnected") return "d";
          if (error === "recovered_disconnect") return "r";
          return "0";
        })
        .join(""),
    [conversations, queryClient, fetchMissing],
  );
  const live = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const projections = conversations.map((conversation) => {
    if (conversation.status === "running" || conversation.pending_elicitations_count)
      return undefined;
    const evidence = conversation.latest_error;
    if (evidence === "clear") return null;
    return evidence === "unknown" ? undefined : (evidence ?? undefined);
  });
  const queries = useQueries({
    queries: (fetchMissing ? conversations : []).map((c, i) => ({
      // updated_at is the same freshness signal used by the unread dot and
      // refreshed by the shared session-updates socket/list reconciliation.
      queryKey: errorQueryKey(c),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        fetchLatestError(c.id, c.host_online, signal),
      enabled:
        live[i] === "?" &&
        projections[i] === undefined &&
        !isTempConvId(c.id) &&
        !c.provisional &&
        c.status !== "running" &&
        (c.pending_elicitations_count ?? 0) === 0,
      staleTime: Infinity,
      gcTime: SESSION_ERROR_GC_MS,
      retry: false,
    })),
  });
  return conversations.map((_, i) => {
    if (live[i] === "?") {
      if (projections[i] !== undefined) return projections[i];
      return queries[i]?.data !== undefined ? queries[i].data : fetchMissing ? null : undefined;
    }
    if (live[i] === "e") return "error";
    if (live[i] === "d") return "disconnected";
    if (live[i] === "r") return "recovered_disconnect";
    return null;
  });
}

/** Boolean compatibility wrapper for consumers that only need fault presence. */
export function useSessionErrors(conversations: readonly ErrorConversation[]): boolean[] {
  return useSessionErrorStates(conversations).map(
    (state) => state === "error" || state === "disconnected",
  );
}
