// Modified for Triune.
import { LIVE_ITEM_PREFIX } from "@/lib/blocks";
import { forkSession, getSessionSlim, launchRunner, updateSession } from "@/lib/sessionsApi";
import { nativeCodingAgentForSession } from "@/lib/nativeCodingAgents";
import { setSessionDraft, type SessionDraft } from "@/lib/sessionDrafts";
import { readReferenceDraft, writeReferenceDraft } from "@/lib/contextReferenceDrafts";
import type { WorkbenchActions } from "./WorkbenchContext";

export const SUBCHAT_HISTORY_UNAVAILABLE =
  "Wait for the conversation history to load, then retry the subchat.";

const pendingSources = new Set<string>();
interface DurableSubchat {
  id: string;
  agentId: string;
}
const recoverableChildren = new Map<
  string,
  DurableSubchat & { prepared?: boolean; initialize: () => Promise<void> }
>();
const pendingChildren = new Map<string, Promise<DurableSubchat>>();

/** Bind a durable fork through the same host launch API as the ordinary Clone dialog. */
export function createDurableSubchat(
  sourceId: string,
  boundaryId: string | null | undefined,
  retryKey: string,
  onCreated?: (id: string) => void | Promise<void>,
): Promise<DurableSubchat> {
  const pending = pendingChildren.get(retryKey);
  if (pending) return pending;
  const task = (async () => {
    let child = recoverableChildren.get(retryKey);
    if (!child) {
      if (boundaryId === undefined || boundaryId === "") {
        throw new Error(SUBCHAT_HISTORY_UNAVAILABLE);
      }
      const source = await getSessionSlim(sourceId);
      const needsHost = !!(
        source.workspace ||
        source.hostId ||
        nativeCodingAgentForSession(source)
      );
      if (needsHost && (!source.hostId || !source.workspace)) {
        throw new Error(
          "Reconnect the source conversation to a host and directory, then retry the subchat.",
        );
      }
      const session = await forkSession(sourceId, {
        durableSubchat: true,
        ...(boundaryId === null ? { emptyHistory: true } : { upToItemId: boundaryId }),
      });
      let attempted = false;
      child = {
        id: session.id,
        agentId: session.agentId,
        initialize: async () => {
          if (!needsHost && !source.runnerId) return;
          if (attempted) {
            // A dropped launch response may already have bound this child.
            const current = await getSessionSlim(session.id);
            if (current.runnerId && (!needsHost || current.workspace)) return;
          }
          attempted = true;
          if (needsHost) {
            await launchRunner(source.hostId!, session.id, source.workspace!);
          } else {
            await updateSession(session.id, { runnerId: source.runnerId! });
          }
        },
      };
      recoverableChildren.set(retryKey, child);
    }
    if (!child.prepared) {
      await onCreated?.(child.id);
      child.prepared = true;
    }
    try {
      await child.initialize();
    } catch (failure) {
      throw new Error(
        `Subchat ${child.id} could not connect: ${failure instanceof Error ? failure.message : String(failure)}. Retry to reconnect this same subchat.`,
        { cause: failure },
      );
    }
    recoverableChildren.delete(retryKey);
    return { id: child.id, agentId: child.agentId };
  })();
  pendingChildren.set(retryKey, task);
  void task.then(
    () => pendingChildren.delete(retryKey),
    () => pendingChildren.delete(retryKey),
  );
  return task;
}

export function isForkItem(id: string | null): id is string {
  return (
    !!id &&
    ![LIVE_ITEM_PREFIX, "pending:", "temp:"].some((prefix) => id.startsWith(prefix)) &&
    !id.endsWith(":user") &&
    !id.endsWith(":answer")
  );
}

/** Null is a loaded empty prefix. Undefined means the boundary is unknown. */
export function subchatBoundary(
  blocks: readonly { ctx: { itemId: string | null; depth: number } }[],
  history?: {
    loadingConversation: boolean;
    conversationLoadError: unknown;
    historyGeneration: number;
    transcriptCheckpoint: unknown;
    hasMoreHistory: boolean;
    oldestItemId: string | null;
  },
) {
  if (history?.loadingConversation || history?.conversationLoadError) return undefined;
  const last = blocks.findLast(({ ctx }) => ctx.depth === 0 && isForkItem(ctx.itemId));
  if (last) return last.ctx.itemId!;
  if (
    history &&
    (history.historyGeneration > 0 || history.transcriptCheckpoint) &&
    !history.hasMoreHistory &&
    !history.oldestItemId
  )
    return null;
  return undefined;
}

/** Fork immediately and stage the draft before initializing the child. */
export function openDurableSubchat({
  sourceId,
  boundaryId,
  draft,
  openConversation,
  beforeOpen,
}: {
  sourceId: string;
  boundaryId: string | null | undefined;
  draft: SessionDraft;
  openConversation: WorkbenchActions["openConversation"];
  beforeOpen?: (child: DurableSubchat) => void;
}): Promise<string> | null {
  if (pendingSources.has(sourceId)) return null;
  const snapshot: SessionDraft = {
    text: draft.text,
    files: [...draft.files],
    ...(draft.replyDraft
      ? {
          replyDraft: {
            ...draft.replyDraft,
            quotes: draft.replyDraft.quotes.map((quote) => ({ ...quote })),
          },
        }
      : {}),
  };
  const references = readReferenceDraft(sourceId);
  pendingSources.add(sourceId);
  const task = (async () => {
    const child = await createDurableSubchat(
      sourceId,
      boundaryId,
      `composer:${sourceId}`,
      (childId) => {
        setSessionDraft(childId, snapshot);
        if (references.length) writeReferenceDraft(childId, references);
      },
    );
    beforeOpen?.(child);
    openConversation(child.id, { mode: "preferred" });
    return child.id;
  })();
  void task.then(
    () => pendingSources.delete(sourceId),
    () => pendingSources.delete(sourceId),
  );
  return task;
}
