// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useSyncExternalStore } from "react";
import type { NativeAction } from "@/lib/nativeWorkspace";
import type { QuoteSource } from "@/lib/contextReferences";
import type { ReplyQuoteAnchor } from "@/lib/replyDraft";

interface SelectionOwner {
  conversationId: string;
  reply: (text: string, anchor: ReplyQuoteAnchor) => void;
  ask?: (source: QuoteSource) => void;
  sendTo?: (source: QuoteSource) => void;
}

// The popup and transcript are siblings. Bind only the popup mounted for this exact pane.
const owners = new WeakMap<HTMLElement, SelectionOwner>();
const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function registerTranscriptSelection(pane: HTMLElement, owner: SelectionOwner) {
  owners.set(pane, owner);
  listeners.forEach((notify) => notify());
  return () => {
    if (owners.get(pane) === owner) {
      owners.delete(pane);
      listeners.forEach((notify) => notify());
    }
  };
}

export function useTranscriptSelection(pane: HTMLElement | null, conversationId: string | null) {
  return useSyncExternalStore(
    subscribe,
    () => {
      const owner = pane && owners.get(pane);
      return owner && owner.conversationId === conversationId ? owner : null;
    },
    () => null,
  );
}

export function performTranscriptSelection(
  pane: HTMLElement,
  owner: SelectionOwner,
  action: NativeAction,
  row: { text: string; itemId: string; boundaryId: string },
): boolean {
  const { index, value } = action;
  if (
    owners.get(pane) !== owner ||
    index === undefined ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    !value?.trim() ||
    !row.text.startsWith(value, index)
  )
    return false;
  const text = value.trim();
  const { conversationId } = owner;
  if (action.type === "reply") owner.reply(text, { conversationId, itemId: row.itemId });
  else if (action.type === "ask" || action.type === "sendTo") {
    const open = owner[action.type];
    if (!open) return false;
    open({ conversationId, boundaryId: row.boundaryId, messageIds: [row.boundaryId], text });
  } else return false;
  return true;
}
