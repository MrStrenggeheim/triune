// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConversationChatStore, useIsScopedConversation } from "@/workbench/ScopedChatStore";
import { useNativeAvailable, useNativeSurface, type NativeHandler } from "@/lib/nativeWorkspace";
import { useCompanion } from "@/mobile/CompanionContext";
import { useForkDialog } from "@/shell/ForkDialogContext";
import { useChatScrollPreference } from "@/lib/chatScrollPreference";
import { useFoldAssistantNarration } from "@/lib/foldNarrationPreferences";
import { useRebasePath } from "@/lib/routing";
import { withBasePath } from "@/lib/basePath";
import { buildMessageDeepLink } from "@/lib/messageDeepLink";
import { copyText } from "@/lib/clipboard";
import { copyMarkdown } from "@/lib/copyMarkdown";
import { toast } from "@/lib/notifications";
import type { Bubble } from "@/lib/renderItems";
import type { TranscriptHistoryWindow } from "@/store/chatStore";
import type { TranscriptViewSnapshot } from "@/lib/transcriptReaderCheckpoint";
import { nativeTranscriptRows } from "./NativeTranscriptRows";
import { performTranscriptSelection, useTranscriptSelection } from "./NativeTranscriptSelection";

interface Options {
  enabled: boolean;
  scope: string;
  conversationId: string | null;
  pane: HTMLElement | null;
  readOnly: boolean;
  bubbles: Bubble[];
  awaiting: Bubble[];
  working?: string;
  hasOlder: boolean;
  loading: boolean;
  historyWindow?: TranscriptHistoryWindow;
  saved?: TranscriptViewSnapshot;
  pageWindow: (
    direction: "older" | "newer",
    limit: number,
    signal: AbortSignal,
  ) => Promise<boolean> | undefined;
  latest: () => void;
  reveal: (key: string, itemId?: string) => void;
  remember: (snapshot: TranscriptViewSnapshot) => void;
}

export function useNativeTranscript(options: Options) {
  const { conversationId, scope, pane, bubbles, awaiting, historyWindow, working, saved } = options;
  const store = useConversationChatStore();
  const docked = useIsScopedConversation();
  const oldest = store((s) => s.oldestItemId);
  const generation = store((s) => s.historyGeneration);
  const available = useNativeAvailable();
  const [web, setWeb] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const eligible = available && options.enabled && !!conversationId && !!pane;
  const selection = useTranscriptSelection(
    eligible && !options.readOnly ? pane : null,
    conversationId,
  );
  const companion = useCompanion();
  const fork = useForkDialog();
  const canFork = !!fork?.canFork && !fork.disabledReason;
  const rebase = useRebasePath();
  const follow = useChatScrollPreference() === "follow";
  const foldNarration = useFoldAssistantNarration();
  const model = useMemo(() => {
    if (!eligible || !conversationId || web === scope) return null;
    try {
      const result = nativeTranscriptRows(awaiting.length ? [...bubbles, ...awaiting] : bubbles, {
        conversationId,
        hidden: companion?.hidden,
        canFork,
        foldNarration,
        selection: selection
          ? ["reply", ...(selection.ask ? ["ask"] : []), ...(selection.sendTo ? ["sendTo"] : [])]
          : [],
      });
      if (!result.rows.length) return null;
      if (working) result.rows.push({ id: "working", kind: "status", text: working });
      return result;
    } catch (error) {
      console.warn(
        "Showing the full web transcript because a row could not be represented.",
        error,
      );
      return null;
    }
  }, [
    eligible,
    conversationId,
    web,
    scope,
    bubbles,
    awaiting,
    working,
    companion?.hidden,
    canFork,
    foldNarration,
    selection,
  ]);

  const loading = historyWindow ? !!historyWindow.loading : options.loading;
  const older = historyWindow
    ? historyWindow.hasOlder
      ? historyWindow.blocks.at(0)?.ctx.itemId
      : null
    : options.hasOlder
      ? oldest
      : null;
  const newer = historyWindow?.hasNewer ? historyWindow.blocks.at(-1)?.ctx.itemId : null;
  const pending = useRef<AbortController | null>(null);
  const bindingScope = model ? JSON.stringify([scope, historyWindow?.anchorId, generation]) : null;
  useLayoutEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
    },
    [bindingScope],
  );

  const handle: NativeHandler = async (action) => {
    const current = store.getState();
    if (
      !model ||
      !pane ||
      !conversationId ||
      current.conversationId !== conversationId ||
      current.historyGeneration !== generation
    )
      return false;
    if (action.type === "latest") {
      pending.current?.abort();
      options.latest();
      options.remember({ atBottom: true });
      return true;
    }
    if (action.type === "older" || action.type === "newer") {
      const cursor = action.type === "older" ? older : newer;
      if (pending.current || loading || !cursor || action.id !== cursor) return false;
      if (
        !historyWindow &&
        (current.loadingMoreHistory || !current.hasMoreHistory || current.oldestItemId !== cursor)
      )
        return false;
      const controller = new AbortController();
      pending.current = controller;
      try {
        if (historyWindow)
          return (await options.pageWindow(action.type, 100, controller.signal)) ?? false;
        await current.loadMoreHistory(undefined, {
          limit: 100,
          signal: controller.signal,
          readerGesture: true,
        });
        return !controller.signal.aborted;
      } finally {
        if (pending.current === controller) pending.current = null;
      }
    }
    const binding = action.id && model.bindings.get(action.id);
    if (!binding) return false;
    const { row, key, itemId, boundaryId } = binding;
    if (action.type === "web") {
      setWeb(scope);
      options.reveal(key, itemId);
      return true;
    }
    if (
      action.type === "position" &&
      action.index !== undefined &&
      Number.isSafeInteger(action.index)
    ) {
      options.remember({
        atBottom: false,
        anchorKey: key,
        anchorItemId: itemId,
        anchorOffset: action.index,
        fallbackOffset: 0,
      });
      return true;
    }
    if (!row.actions?.includes(action.type)) return false;
    if (action.type === "fork" && canFork && fork && binding.forkId) {
      fork.openForkDialog({ sourceSessionId: conversationId, upToItemId: binding.forkId });
      return true;
    }
    if (action.type === "report" && companion && binding.answer) {
      companion.report(binding.answer);
      return true;
    }
    if (action.type === "copy" || action.type === "link") {
      try {
        if (action.type === "copy" && binding.copy) await copyMarkdown(binding.copy());
        else if (action.type === "link" && boundaryId) {
          const href = new URL(
            withBasePath(rebase("/c/" + encodeURIComponent(conversationId))),
            window.location.href,
          ).href;
          await copyText(buildMessageDeepLink(boundaryId, href));
        } else return false;
        toast.success(action.type === "copy" ? "Copied" : "Link copied");
        return true;
      } catch {
        toast.error("Could not copy message");
        return false;
      }
    }
    return (
      !!selection &&
      !!itemId &&
      !!boundaryId &&
      performTranscriptSelection(pane, selection, action, { text: row.text, itemId, boundaryId })
    );
  };

  const restore =
    model && saved && !saved.atBottom
      ? Array.from(model.bindings.values()).find((binding) =>
          saved.anchorItemId
            ? binding.itemId === saved.anchorItemId
            : binding.key === saved.anchorKey,
        )
      : undefined;
  const state = model && {
    rows: model.rows,
    older,
    newer,
    loading,
    follow,
    windowed: !!historyWindow,
    restore: restore?.row.id,
    offset: saved && !saved.atBottom ? saved.anchorOffset : 0,
  };
  const active = useNativeSurface(
    "transcript",
    bindingScope,
    state,
    handle,
    docked ? pane : anchor,
  );
  useLayoutEffect(() => {
    if (!active || !pane) return;
    pane.toggleAttribute("inert", true);
    return () => pane.removeAttribute("inert");
  }, [active, pane]);
  return {
    active,
    available,
    docked,
    setAnchor,
    resume: eligible && web === scope ? () => setWeb(null) : undefined,
  };
}
