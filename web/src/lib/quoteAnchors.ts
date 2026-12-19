// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { getBasePath } from "./basePath";
import { getOmnigentServerIdentity } from "./host";
import { getCurrentUserId } from "./identity";
import { readComposerDraft, type StoredReplyDraft } from "./replyDraft";
import { readResourceViewState, writeResourceViewState } from "./resourceViewStorage";

// Reader storage already bounds entries and bytes per server and user.
const MAX_QUOTES = 32;

function key(conversationId: string, ownerId: string) {
  return JSON.stringify(["quote-anchors", getBasePath(), conversationId, ownerId]);
}

function savedId(value: unknown): value is string {
  return typeof value === "string" && /^(?!live:|pend_)[\w.:-]{1,256}$/.test(value);
}

export function rememberQuoteAnchors(
  conversationId: string | null,
  stableId: string,
  text: string,
  replyDraft?: StoredReplyDraft,
) {
  if (!conversationId || !replyDraft || !getCurrentUserId() || !getOmnigentServerIdentity()) return;
  const draft = readComposerDraft({ text, replyDraft })?.replyDraft;
  if (!draft || !savedId(stableId)) return;
  const ids: (string | null)[] = [];
  for (const { before, anchor } of draft.quotes.slice(0, MAX_QUOTES)) {
    // Authored Markdown can introduce or hide bands, making later ordinals ambiguous.
    if (/^[ \t]*(?:>|~~~|```)/m.test(before)) break;
    ids.push(
      anchor?.conversationId === conversationId && savedId(anchor.itemId) ? anchor.itemId : null,
    );
  }
  if (ids.some(Boolean)) writeResourceViewState(key(conversationId, stableId), ids);
}

export function quoteAnchor(
  conversationId: string,
  ownerIds: readonly string[],
  quoteIndex: number,
): string | undefined {
  if (!Number.isInteger(quoteIndex) || quoteIndex < 0 || quoteIndex >= MAX_QUOTES) return;
  if (!conversationId || !getCurrentUserId() || !getOmnigentServerIdentity()) return;
  for (const ownerId of ownerIds) {
    if (!savedId(ownerId)) continue;
    const ids = readResourceViewState<unknown>(key(conversationId, ownerId));
    const id = Array.isArray(ids) ? ids[quoteIndex] : undefined;
    if (savedId(id) && !ownerIds.includes(id)) return id;
  }
  return undefined;
}
