// Modified for Triune.
import type { Conversation, ConversationsPage, SessionSortBy } from "@/hooks/useConversations";
import type { ConversationsInfiniteData } from "./sessionListCache";

export type ScopeCacheData = ConversationsInfiniteData & { windowSize: number };

/** Replace the refreshed window; retain older history only beyond the refresh cap. */
export function refreshScopeWindow(
  current: ScopeCacheData | undefined,
  incomingPage: ConversationsPage,
  limit: number,
  sortBy: SessionSortBy = "updated_at",
  sidebarOrdering = true,
): ScopeCacheData {
  const incoming = retainSidebarPageRecency(incomingPage, current?.pages);
  const compare = (a: Conversation, b: Conversation) =>
    compareSessionRows(a, b, sortBy, sidebarOrdering);
  const windowSize =
    current?.windowSize ?? Math.max(limit, current?.pages.flatMap((page) => page.data).length ?? 0);
  if (windowSize <= limit || !incoming.has_more) {
    // The server breaks timestamp ties differently; sort so a refresh cannot
    // undo the order appendScopePage produced. The cursor stays the server's.
    const rows = [...incoming.data].sort(compare);
    return {
      pages: [{ ...incoming, data: rows, first_id: rows[0]?.id ?? null }],
      pageParams: [undefined],
      windowSize,
    };
  }
  const previous = current?.pages.flatMap((page) => page.data) ?? [];
  const incomingTail = incoming.data.at(-1);
  const older = incomingTail ? previous.filter((row) => compare(row, incomingTail) > 0) : previous;
  const rows = dedupeSessionRows([...older, ...incoming.data]).sort(compare);
  const overlaps = incomingTail && previous.some((row) => row.id === incomingTail.id);
  const cursor = overlaps ? current?.pages.at(-1) : incoming;
  return {
    pages: [
      {
        ...incoming,
        data: rows,
        first_id: rows[0]?.id ?? null,
        last_id: cursor?.last_id ?? null,
        has_more: cursor?.has_more ?? false,
      },
    ],
    pageParams: [undefined],
    windowSize,
  };
}

export function appendScopePage(
  current: ScopeCacheData,
  incoming: ConversationsPage,
  pageSize: number,
  sortBy: SessionSortBy = "updated_at",
  sidebarOrdering = true,
): ScopeCacheData {
  const rows = dedupeSessionRows([
    ...current.pages.flatMap((page) => page.data),
    ...incoming.data,
  ]).sort((a, b) => compareSessionRows(a, b, sortBy, sidebarOrdering));
  return {
    pages: [{ ...incoming, data: rows, first_id: rows[0]?.id ?? null }],
    pageParams: [undefined],
    windowSize:
      (current.windowSize ?? current.pages.flatMap((page) => page.data).length) + pageSize,
  };
}

export function dedupeSessionRows(rows: Conversation[]): Conversation[] {
  const byId = new Map<string, Conversation>();
  for (const row of rows) {
    const previous = byId.get(row.id);
    if (!previous) byId.set(row.id, row);
    else {
      const [winner, other] =
        row.updated_at >= previous.updated_at ? [row, previous] : [previous, row];
      byId.set(row.id, retainSidebarUpdatedAt(winner, other.sidebar_updated_at));
    }
  }
  return [...byId.values()];
}

export function compareSessionRows(
  a: Conversation,
  b: Conversation,
  sortBy: SessionSortBy = "updated_at",
  sidebarOrdering = false,
): number {
  const timestamp = (row: Conversation) =>
    sidebarOrdering && sortBy === "updated_at" ? sidebarUpdatedAt(row) : row[sortBy];
  return timestamp(b) - timestamp(a) || b.id.localeCompare(a.id);
}

/** Use answer recency where the server supplies it and support older lists. */
export function sidebarUpdatedAt(row: Conversation): number {
  return row.sidebar_updated_at ?? row.updated_at;
}

/** A delayed row or a partial frame cannot undo a confirmed final answer. */
export function retainSidebarUpdatedAt<T extends Pick<Conversation, "sidebar_updated_at">>(
  incoming: T,
  previous: T["sidebar_updated_at"],
): T {
  return previous != null &&
    (incoming.sidebar_updated_at == null || incoming.sidebar_updated_at < previous)
    ? { ...incoming, sidebar_updated_at: previous }
    : incoming;
}

export function retainSidebarPageRecency(
  incoming: ConversationsPage,
  previous: readonly ConversationsPage[] | undefined,
): ConversationsPage {
  if (!previous?.length) return incoming;
  const known = new Map<string, number>();
  for (const page of previous) {
    for (const row of page.data) {
      if (row.sidebar_updated_at != null) {
        known.set(
          row.id,
          Math.max(known.get(row.id) ?? row.sidebar_updated_at, row.sidebar_updated_at),
        );
      }
    }
  }
  if (!known.size) return incoming;
  const data = incoming.data.map((row) => retainSidebarUpdatedAt(row, known.get(row.id)));
  return data.some((row, index) => row !== incoming.data[index]) ? { ...incoming, data } : incoming;
}

/** Only the merged prefix above both unfinished scopes' tails is complete. */
export function mergeScopeRows(
  mine: Conversation[],
  shared: Conversation[],
  mineHasMore: boolean,
  sharedHasMore: boolean,
  mineCursor?: string | null,
  sharedCursor?: string | null,
  sortBy: SessionSortBy = "updated_at",
  sidebarOrdering = true,
): { rows: Conversation[]; watermark: Conversation | undefined } {
  const compare = (a: Conversation, b: Conversation) =>
    compareSessionRows(a, b, sortBy, sidebarOrdering);
  const mineTail = mine.find((row) => row.id === mineCursor) ?? mine.at(-1);
  const sharedTail = shared.find((row) => row.id === sharedCursor) ?? shared.at(-1);
  const tails = [mineHasMore ? mineTail : undefined, sharedHasMore ? sharedTail : undefined]
    .filter((row): row is Conversation => row !== undefined)
    .sort(compare);
  const watermark = tails[0];
  const rows = dedupeSessionRows([...mine, ...shared]).sort(compare);
  return {
    rows: watermark ? rows.filter((row) => compare(row, watermark) <= 0) : rows,
    watermark,
  };
}

export function sessionRowsPage(rows: Conversation[], hasMore = false): ConversationsPage {
  return {
    data: rows,
    first_id: rows[0]?.id ?? null,
    last_id: rows.at(-1)?.id ?? null,
    has_more: hasMore,
  };
}
