// Modified for Triune.

import { readReferenceDraft, writeReferenceDraft } from "./contextReferenceDrafts";
import type { ContextReference } from "./contextReferences";
import { getSessionDraft, setSessionDraft } from "./sessionDrafts";
import { useChatStore } from "@/store/chatStore";
import {
  appendReplyQuote,
  serializeReplyDraft,
  snapshotReplyDraft,
  restoreReplyDraft,
  type ReplyQuoteSource,
} from "./replyDraft";

const destinations = new Map<
  string,
  {
    insert: (text: string, trailingGap?: boolean) => void;
    quote?: (text: string, source?: ReplyQuoteSource) => void;
  }
>();
export function registerQuoteDestination(
  id: string,
  insert: (text: string, trailingGap?: boolean) => void,
  quote?: (text: string, source?: ReplyQuoteSource) => void,
): () => void {
  const destination = { insert, quote };
  destinations.set(id, destination);
  return () => {
    if (destinations.get(id) === destination) destinations.delete(id);
  };
}
export function appendDraftText(text: string, addition: string, trailingGap = true): string {
  return (text ? `${text}\n\n${addition}` : addition) + (trailingGap ? "\n\n" : "");
}

export function restoreStartupInputText(id: string, text: string): void {
  insertDraft(id, text, false, false);
}

/** Insert only; this module never sends or changes conversation parentage. */
export function insertQuoteDraft(
  id: string,
  text: string,
  asQuote = false,
  source?: ReplyQuoteSource,
): void {
  insertDraft(id, text, asQuote, true, source?.conversationId === id ? undefined : source);
}

function insertDraft(
  id: string,
  text: string,
  asQuote: boolean,
  trailingGap: boolean,
  source?: ReplyQuoteSource,
) {
  const mounted = destinations.get(id);
  if (mounted) {
    if (!trailingGap) mounted.insert(text, false);
    else if (asQuote && mounted.quote) {
      if (source) mounted.quote(text, source);
      else mounted.quote(text);
    } else if (asQuote && source) {
      mounted.insert(serializeReplyDraft({ quotes: [{ before: "", text, source }], text: "" }));
    } else mounted.insert(text);
    return;
  }
  const existing = getSessionDraft(id);
  const side = useChatStore.getState().sideChatComposers[id];
  const draft = side ?? restoreReplyDraft(existing?.text ?? "", existing?.replyDraft);
  const next = {
    ...(asQuote
      ? appendReplyQuote(draft, text, source)
      : {
          ...draft,
          quotes: draft.quotes ?? [],
          text: appendDraftText(draft.text, text, trailingGap),
        }),
    files: side?.files ?? existing?.files ?? [],
  };
  setSessionDraft(id, {
    text: serializeReplyDraft(next),
    replyDraft: snapshotReplyDraft(next),
    files: next.files,
  });
  useChatStore.getState().updateSideChatComposer(id, () => next);
}

/** Keep exact context in an inspectable chip and the selected quote readable in the draft. */
export function insertQuoteReference(
  id: string,
  reference: ContextReference,
  inherited = false,
  source?: ReplyQuoteSource,
): void {
  const current = readReferenceDraft(id);
  const alreadyInserted = current.some(
    (item) => item.version === 1 && item.snapshot_id === reference.snapshot_id,
  );
  writeReferenceDraft(id, [
    ...current.filter((item) => item.version !== 1 || item.snapshot_id !== reference.snapshot_id),
    { ...reference, inherited_by: inherited ? id : undefined },
  ]);
  if (reference.quote && !alreadyInserted) insertQuoteDraft(id, reference.quote, true, source);
}
