// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  CHAT_SEARCH_BODY_SELECTOR,
  renderedCharacters,
  type SearchSource,
} from "./chatSearchHighlights";
import { isPathologicalMarkdownText } from "./markdownText";
import { isMessageItem } from "./conversationItems";
import { messageSearchSource } from "./messageSearchSource";
import { quoteAnchor } from "./quoteAnchors";
import { fetchSessionItemsPage } from "./sessionsApi";

function quoteText(text: string) {
  return text.replace(/\s+/gu, " ").trim();
}

export function readQuoteText(band: Element) {
  return quoteText(renderedCharacters(band, "[data-quote-source]").text.replaceAll("\0", ""));
}

interface MarkdownNode {
  type: string;
  children?: MarkdownNode[];
  value?: string;
}

function visibleText(node: MarkdownNode): string {
  if (node.type === "blockquote" || node.type === "html") return "\0";
  if (node.type === "break") return " ";
  if (node.value !== undefined) return node.value;
  return (node.children ?? []).map(visibleText).join(node.type === "root" ? " " : "");
}

/** Only parse plausible candidates, using the same synchronous parser as MediaBatch. */
export function containsQuote(markdown: string, text: string, word = longestWord(text)) {
  if (!text) return false;
  if (word && !markdown.includes(word)) return false;
  if (isPathologicalMarkdownText(markdown))
    return !/^\s*>/m.test(markdown) && quoteText(markdown).includes(text);
  if (!/[>*_~\x60[<&\\]/.test(markdown)) return quoteText(markdown).includes(text);
  let found = false;
  const inspect = () => (tree: MarkdownNode) => {
    found = quoteText(visibleText(tree)).includes(text);
  };
  Markdown({
    children: markdown,
    remarkPlugins: [remarkGfm, inspect],
    allowedElements: [],
    skipHtml: true,
  });
  return found;
}

function longestWord(text: string) {
  return text
    .match(/[\p{Letter}\p{Number}]+/gu)
    ?.reduce((best, word) => (word.length > best.length ? word : best), "");
}

async function uniqueMatch(sources: readonly SearchSource[], text: string, signal: AbortSignal) {
  const word = longestWord(text);
  let match: string | undefined;
  let start = performance.now();
  for (const source of sources) {
    if (performance.now() - start > 8) {
      // oxlint-disable-next-line no-await-in-loop -- yield to input during long transcript scans
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      start = performance.now();
    }
    if (signal.aborted) return null;
    if (!containsQuote(source.text, text, word)) continue;
    if (match) return null;
    match = source.itemId;
  }
  return match;
}

/** Older sends stored no pointer. Never infer one from a later reply or a repeated quote. */
export async function earlierQuoteSource(
  conversationId: string,
  sources: readonly SearchSource[],
  ownerId: string,
  quoteIndex: number,
  text: string,
  hasOlder: boolean,
  signal: AbortSignal,
): Promise<string | undefined> {
  const end = sources.findIndex((source) => source.itemId === ownerId);
  if (end < 0 || !text) return;
  const hint = quoteAnchor(conversationId, [ownerId, ...(sources[end].aliases ?? [])], quoteIndex);
  if (hint) {
    const loaded = sources.filter(
      (source) => source.itemId === hint || source.rowId === hint || source.aliases?.includes(hint),
    );
    if (!loaded.length && hasOlder) return hint;
    const valid = loaded.find(
      (source) => sources.indexOf(source) < end && containsQuote(source.text, text),
    );
    if (valid) return valid.itemId;
  }
  const match = await uniqueMatch(sources.slice(0, end), text, signal);
  if (match !== undefined || !hasOlder) return match ?? undefined;
  // Inspect bounded older pages without moving the reader for a failed lookup.
  let cursor = sources[0].itemId;
  for (let page = 0; page < 8 && !signal.aborted; page++) {
    // oxlint-disable-next-line no-await-in-loop -- each page yields the next older cursor
    const history = await fetchSessionItemsPage(conversationId, {
      olderThan: cursor,
      limit: 100,
      signal,
    });
    const pageSources = history.items.flatMap((item) =>
      isMessageItem(item) && !item.is_meta
        ? [{ itemId: item.id, rowId: item.response_id, text: messageSearchSource(item.content) }]
        : [],
    );
    // oxlint-disable-next-line no-await-in-loop -- stop on ambiguous or exact matches
    const older = await uniqueMatch(pageSources, text, signal);
    if (older !== undefined) return older ?? undefined;
    const next = history.items[0]?.id;
    if (!history.hasMore || !next || next === cursor) break;
    cursor = next;
  }
  return undefined;
}

/** Map literal text across inline markup and rendered line breaks without changing Selection. */
export function quoteRange(row: Element, text: string, sectionId?: string): Range | null {
  if (!text) return null;
  const expression = new RegExp(
    text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+"),
    "u",
  );
  for (const body of row.querySelectorAll(CHAT_SEARCH_BODY_SELECTOR)) {
    const section = body.closest<HTMLElement>("[data-search-item-id]");
    if (sectionId && section && section.dataset.searchItemId !== sectionId) continue;
    const { text: rendered, points } = renderedCharacters(body, "blockquote");
    const match = expression.exec(rendered);
    if (!match) continue;
    const first = points[match.index];
    const last = points[match.index + match[0].length - 1];
    if (!first || !last) continue;
    const range = body.ownerDocument.createRange();
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset + 1);
    return range;
  }
  return null;
}
