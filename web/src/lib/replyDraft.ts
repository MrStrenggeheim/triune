// Modified for Triune.
import { nanoid } from "nanoid";
import { titledMarkdownLink } from "./markdownText";

export interface ReplyQuoteAnchor {
  conversationId: string;
  itemId: string;
}

export type ReplyQuoteSource = ReplyQuoteAnchor &
  ({ title: string } | { sameChat: true; title?: never });

export interface ReplyQuote {
  id: string;
  before: string;
  text: string;
  source?: ReplyQuoteSource;
  anchor?: ReplyQuoteAnchor;
}

export interface ReplyDraft {
  quotes: ReplyQuote[];
  text: string;
}

export interface StoredReplyDraft {
  version: 1;
  quotes: Omit<ReplyQuote, "id">[];
  text: string;
}

export interface ComposerDraft {
  text: string;
  replyDraft?: StoredReplyDraft;
}

function joinParagraphs(parts: string[]): string {
  return parts.reduce((joined, part) => {
    if (!joined || !part) return joined + part;
    const trailing = joined.match(/(?:\r?\n){1,2}$/)?.[0].match(/\n/g)?.length ?? 0;
    const leading = part.match(/^(?:\r?\n){1,2}/)?.[0].match(/\n/g)?.length ?? 0;
    return joined + "\n".repeat(Math.max(0, 2 - trailing - leading)) + part;
  }, "");
}

export function serializeReplyDraft(draft: Omit<StoredReplyDraft, "version">): string {
  if (draft.quotes.length === 0) return draft.text;
  return joinParagraphs([
    ...draft.quotes.flatMap((quote) => [
      quote.before,
      [
        ...(quote.source?.title !== undefined ? [sourceLinkLine(quote.source), ""] : []),
        ...quote.text.split("\n"),
      ]
        .map((line) => `> ${line}`)
        .join("\n"),
    ]),
    draft.text,
  ]);
}

function sourceLinkLine(source: ReplyQuoteAnchor & { title: string }): string {
  const href = `/c/${encodeURIComponent(source.conversationId)}?message=${encodeURIComponent(source.itemId)}&quote=1`;
  return titledMarkdownLink(source.title, href);
}

export function quoteSourceFromHref(href: string | undefined): ReplyQuoteAnchor | null {
  if (!href?.startsWith("/c/")) return null;
  try {
    const url = new URL(href, "https://triune.invalid");
    const id = url.pathname.match(/^\/c\/([^/]+)$/)?.[1];
    const itemId = url.searchParams.get("message");
    return id && itemId && url.searchParams.get("quote") === "1"
      ? { conversationId: decodeURIComponent(id), itemId }
      : null;
  } catch {
    return null;
  }
}

export function snapshotReplyDraft(draft: ReplyDraft): StoredReplyDraft | undefined {
  if (draft.quotes.length === 0) return undefined;
  return {
    version: 1,
    quotes: draft.quotes.map(({ before, text, source, anchor }) => ({
      before,
      text,
      ...(source ? { source } : {}),
      ...(anchor ? { anchor } : {}),
    })),
    text: draft.text,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Unannotated or unsupported drafts remain plain text, never inferred cards. */
export function readComposerDraft(value: unknown): ComposerDraft | undefined {
  if (typeof value === "string") return { text: value };
  if (!isRecord(value) || typeof value.text !== "string") return undefined;
  const plain = { text: value.text };
  const saved = value.replyDraft;
  if (
    !isRecord(saved) ||
    saved.version !== 1 ||
    typeof saved.text !== "string" ||
    !Array.isArray(saved.quotes) ||
    saved.quotes.length === 0
  )
    return plain;
  const quotes: StoredReplyDraft["quotes"] = [];
  for (const quote of saved.quotes) {
    if (!isRecord(quote) || typeof quote.before !== "string" || typeof quote.text !== "string")
      return plain;
    const savedSource = quote.source;
    let source: ReplyQuoteSource | undefined;
    if (savedSource !== undefined) {
      if (
        !isRecord(savedSource) ||
        typeof savedSource.conversationId !== "string" ||
        typeof savedSource.itemId !== "string" ||
        typeof savedSource.title !== "string"
      )
        return plain;
      source = {
        conversationId: savedSource.conversationId,
        itemId: savedSource.itemId,
        title: savedSource.title,
      };
    }
    const anchor = quote.anchor;
    const restored: StoredReplyDraft["quotes"][number] = { before: quote.before, text: quote.text };
    if (source) restored.source = source;
    else if (
      isRecord(anchor) &&
      typeof anchor.conversationId === "string" &&
      typeof anchor.itemId === "string"
    )
      restored.anchor = { conversationId: anchor.conversationId, itemId: anchor.itemId };
    quotes.push(restored);
  }
  const replyDraft: StoredReplyDraft = { version: 1, quotes, text: saved.text };
  return serializeReplyDraft(replyDraft) === value.text ? { ...plain, replyDraft } : plain;
}

export function restoreReplyDraft(text: string, replyDraft?: StoredReplyDraft): ReplyDraft {
  const saved = readComposerDraft({ text, replyDraft })?.replyDraft;
  return saved
    ? { quotes: saved.quotes.map((quote) => ({ ...quote, id: nanoid() })), text: saved.text }
    : { quotes: [], text };
}

export interface ReplyQuotePosition {
  textId: string | null;
  offset: number;
}

/** Only a collapsed caret on an empty line overrides the usual append destination. */
export function emptyReplyLine(input: HTMLTextAreaElement | null): ReplyQuotePosition | undefined {
  if (!input?.isConnected || input.selectionStart !== input.selectionEnd) return;
  const { value, selectionStart: offset } = input;
  if (offset > 0 && value[offset - 1] !== "\n") return;
  if (offset < value.length && value[offset] !== "\n") return;
  return { textId: input.dataset.replyTextId ?? null, offset };
}

export function appendReplyQuote(
  draft: { quotes?: ReplyQuote[]; text: string },
  text: string,
  source?: ReplyQuoteSource,
  position?: ReplyQuotePosition,
): ReplyDraft {
  const quotes = [...(draft.quotes ?? [])];
  const index = position?.textId ? quotes.findIndex((quote) => quote.id === position.textId) : -1;
  const next = quotes[index];
  const value = next?.before ?? draft.text;
  const offset = position && (!position.textId || next) ? position.offset : value.length;
  // The quote supplies the line boundary before the suffix. Keep any additional breaks.
  const suffix = value.slice(offset).replace(/^\r?\n/, "");
  if (next) quotes[index] = { ...next, before: suffix };
  quotes.splice(next ? index : quotes.length, 0, {
    id: nanoid(),
    before: value.slice(0, offset),
    text: text.replace(/\r\n?/g, "\n"),
    ...(source && "sameChat" in source
      ? { anchor: { conversationId: source.conversationId, itemId: source.itemId } }
      : source && { source }),
  });
  return { quotes, text: next ? draft.text : suffix };
}

export function removeReplyQuote(draft: ReplyDraft, id: string): ReplyDraft {
  const index = draft.quotes.findIndex((quote) => quote.id === id);
  if (index < 0) return draft;
  const quotes = [...draft.quotes];
  const [removed] = quotes.splice(index, 1);
  const next = quotes[index];
  if (next) {
    quotes[index] = { ...next, before: joinParagraphs([removed!.before, next.before]) };
    return { ...draft, quotes };
  }
  return { quotes, text: joinParagraphs([removed!.before, draft.text]) };
}

/** Move one atomic quote into authored text, retaining every authored character and quote ID. */
export function moveReplyQuote(
  draft: ReplyDraft,
  id: string,
  targetTextId: string | null,
  offset: number,
): ReplyDraft {
  const sourceIndex = draft.quotes.findIndex((quote) => quote.id === id);
  if (sourceIndex < 0 || !Number.isFinite(offset)) return draft;
  const source = draft.quotes[sourceIndex]!;
  const target =
    targetTextId === null ? null : draft.quotes.find((quote) => quote.id === targetTextId);
  if (targetTextId !== null && !target) return draft;
  let insertion = Math.max(0, Math.min(Math.trunc(offset), (target?.before ?? draft.text).length));
  const quotes = [...draft.quotes];
  quotes.splice(sourceIndex, 1);
  const next = quotes[sourceIndex];
  let text = draft.text;
  if (next) quotes[sourceIndex] = { ...next, before: source.before + next.before };
  else text = source.before + text;
  const destinationTextId = targetTextId === id ? (next?.id ?? null) : targetTextId;
  if (targetTextId !== id && targetTextId === (next?.id ?? null)) insertion += source.before.length;
  const targetIndex =
    destinationTextId === null
      ? quotes.length
      : quotes.findIndex((quote) => quote.id === destinationTextId);
  const targetText = destinationTextId === null ? text : quotes[targetIndex]!.before;
  const moved = { ...source, before: targetText.slice(0, insertion) };
  if (destinationTextId === null) text = targetText.slice(insertion);
  else quotes[targetIndex] = { ...quotes[targetIndex]!, before: targetText.slice(insertion) };
  quotes.splice(targetIndex, 0, moved);
  const unchanged =
    text === draft.text &&
    quotes.every(
      (quote, index) =>
        quote.id === draft.quotes[index]?.id && quote.before === draft.quotes[index]?.before,
    );
  return unchanged ? draft : { ...draft, quotes, text };
}
