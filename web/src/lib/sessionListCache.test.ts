// Modified for Triune.
import { describe, it, expect } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { Conversation, ConversationsPage } from "@/hooks/useConversations";
import {
  type ConversationsInfiniteData,
  type SessionListWireItem,
  collectConversationIds,
  filtersFromConversationQueryKey,
  insertNewRowsIntoPages,
  mergeItemsIntoPages,
  nullsToUndefined,
  overlayArchivedIntoCaches,
  removeIdsFromPages,
} from "./sessionListCache";

function conv(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    object: "conversation",
    title: id,
    created_at: 0,
    updated_at: 0,
    labels: {},
    permission_level: null,
    status: "idle",
    ...overrides,
  };
}

function data(...pages: Conversation[][]): ConversationsInfiniteData {
  return {
    pages: pages.map((rows): ConversationsPage => ({
      data: rows,
      first_id: rows[0]?.id ?? null,
      last_id: rows[rows.length - 1]?.id ?? null,
      has_more: false,
    })),
    pageParams: pages.map(() => undefined),
  };
}

const DEFAULT_FILTERS = { searchQuery: "", includeArchived: false };

// Most cases aren't on a chat route, so no row is the pinned active one.
const NO_ACTIVE = undefined;

describe("mergeItemsIntoPages", () => {
  // TRIUNE-FULL-AUDIT-3542ca6b62838d
  it.skip("overlays changed fields onto the matching row", () => {
    const before = data([conv("a", { status: "idle", title: "old" }), conv("b")]);
    const items = new Map<string, SessionListWireItem>([
      ["a", { id: "a", status: "running", title: "new" }],
    ]);

    const { data: after, found } = mergeItemsIntoPages(before, items, DEFAULT_FILTERS, NO_ACTIVE);

    // The matched row reflects the wire values; the proof the delta
    // traversed into the cache (a broken merge would leave "old"/"idle").
    expect(after!.pages[0].data[0]).toMatchObject({
      id: "a",
      status: "running",
      title: "new",
    });
    // Untouched row keeps its identity (no needless re-render churn).
    expect(after!.pages[0].data[1]).toBe(before.pages[0].data[1]);
    // `found` reports the id so the caller doesn't treat it as a new session.
    expect(found).toEqual(new Set(["a"]));
  });

  // TRIUNE-FULL-AUDIT-d43cdd542d2a18
  it.skip("clears a previously-set field when the wire carries the cleared key", () => {
    const before = data([conv("a", { runner_id: "rnr_old" })]);
    // Frames arrive already run through nullsToUndefined, so a cleared field
    // is present with an `undefined` value (not absent) — that's what lets the
    // merge detect and apply the clear. The key being present is the point: a
    // key-absent overlay would leave the stale "rnr_old".
    const items = new Map<string, SessionListWireItem>([["a", { id: "a", runner_id: undefined }]]);

    const { data: after, found } = mergeItemsIntoPages(before, items, DEFAULT_FILTERS, NO_ACTIVE);

    // runner_id went non-null → cleared: the cached value must be replaced,
    // landing as undefined (the list's absent-field shape), not the stale value.
    expect(after).not.toBe(before);
    expect(after!.pages[0].data[0].runner_id).toBeUndefined();
    expect(found).toEqual(new Set(["a"]));
  });

  // TRIUNE-FULL-AUDIT-ad26044cbf0b25
  it.skip("leaves a cached search_snippet intact when the wire omits the key", () => {
    // search_snippet is search-only: the WS stream excludes it from its dump,
    // so a changed/snapshot frame never carries the key. A key-absent overlay
    // must NOT touch the snippet the search response put in the cache — this is
    // what stops the palette's match preview from flickering away on a tick.
    const before = data([conv("a", { search_snippet: "…setup.py test…" })]);
    const items = new Map<string, SessionListWireItem>([["a", { id: "a", status: "running" }]]);

    const { data: after } = mergeItemsIntoPages(before, items, DEFAULT_FILTERS, NO_ACTIVE);

    // Snippet survives; only the field the frame carried is applied.
    expect(after!.pages[0].data[0].search_snippet).toBe("…setup.py test…");
    expect(after!.pages[0].data[0].status).toBe("running");
  });

  // TRIUNE-FULL-AUDIT-eeba8949d0a16f
  it.skip("returns the same data reference when nothing actually changed", () => {
    const before = data([conv("a", { status: "running" })]);
    // Wire item restates the current values — an idempotent snapshot replay.
    const items = new Map<string, SessionListWireItem>([["a", { id: "a", status: "running" }]]);

    const { data: after, found } = mergeItemsIntoPages(before, items, DEFAULT_FILTERS, NO_ACTIVE);

    // Same reference → React Query notify (and re-render) is skipped.
    // If this returned a new object, idle snapshots would churn the UI.
    expect(after).toBe(before);
    expect(found).toEqual(new Set(["a"]));
  });

  // TRIUNE-FULL-AUDIT-e3874be2b23067
  it.skip("detects label changes structurally despite fresh object identity", () => {
    const before = data([conv("a", { labels: { x: "1" } })]);
    // A freshly-parsed frame always has a new labels object reference;
    // only a value difference should count as a change.
    const sameLabels = new Map<string, SessionListWireItem>([
      ["a", { id: "a", labels: { x: "1" } }],
    ]);
    const changedLabels = new Map<string, SessionListWireItem>([
      ["a", { id: "a", labels: { x: "2" } }],
    ]);

    // Equal labels by value → no change.
    expect(mergeItemsIntoPages(before, sameLabels, DEFAULT_FILTERS, NO_ACTIVE).data).toBe(before);
    // Different label value → row rewritten with the new labels.
    const { data: after } = mergeItemsIntoPages(before, changedLabels, DEFAULT_FILTERS, NO_ACTIVE);
    expect(after).not.toBe(before);
    expect(after!.pages[0].data[0].labels).toEqual({ x: "2" });
  });

  // TRIUNE-FULL-AUDIT-b75d361799840e
  it.skip("does not report ids absent from any page (structural additions)", () => {
    const before = data([conv("a")]);
    const items = new Map<string, SessionListWireItem>([
      ["a", { id: "a", title: "t" }],
      ["zzz", { id: "zzz", title: "new session" }],
    ]);

    const { found } = mergeItemsIntoPages(before, items, DEFAULT_FILTERS, NO_ACTIVE);

    // "zzz" isn't in the cache, so it's NOT found — the caller uses this
    // to trigger a refetch rather than guessing its sort position.
    expect(found.has("a")).toBe(true);
    expect(found.has("zzz")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-265d6bb075eed4
  it.skip("removes rows that no longer belong in the unarchived query", () => {
    const before = data([conv("a", { archived: false }), conv("b", { archived: false })]);
    const items = new Map<string, SessionListWireItem>([["a", { id: "a", archived: true }]]);

    const {
      data: after,
      found,
      needsRefetch,
    } = mergeItemsIntoPages(before, items, { includeArchived: false, searchQuery: "" }, NO_ACTIVE);

    // A pushed archive delta must not leave the row visible in the
    // default sidebar query while the server refetch is in flight.
    expect(after!.pages[0].data.map((row) => row.id)).toEqual(["b"]);
    expect(found).toEqual(new Set(["a"]));
    expect(needsRefetch).toBe(true);
  });

  it("does not refetch on a runner_online-only push delta", () => {
    // runner_online is no longer a list membership / sort dimension — the
    // sidebar fetches one undifferentiated session list, so a liveness
    // change is patched into the visible row without forcing a server
    // reconciliation.
    const before = data([conv("a", { runner_online: true }), conv("b", { runner_online: true })]);
    const items = new Map<string, SessionListWireItem>([["a", { id: "a", runner_online: false }]]);

    const { data: after, needsRefetch } = mergeItemsIntoPages(
      before,
      items,
      DEFAULT_FILTERS,
      NO_ACTIVE,
    );

    expect(after!.pages[0].data.map((row) => [row.id, row.runner_online])).toEqual([
      ["a", false],
      ["b", true],
    ]);
    expect(needsRefetch).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-ca3c5e02456399
  it.skip("asks for a refetch when a searched row's title changes", () => {
    const before = data([conv("a", { title: "alpha" })]);
    const items = new Map<string, SessionListWireItem>([["a", { id: "a", title: "beta" }]]);

    const { data: after, needsRefetch } = mergeItemsIntoPages(
      before,
      items,
      { searchQuery: "alp", includeArchived: false },
      NO_ACTIVE,
    );

    // The local cache cannot know whether the server-side search still
    // matches via title or item content, so it patches the row then
    // reconciles with the filtered list endpoint.
    expect(after!.pages[0].data[0].title).toBe("beta");
    expect(needsRefetch).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-59387154ca990e
  it.skip("patches a known root without refetching a complete page", () => {
    const before = data([conv("a", { updated_at: 1 })]);
    const items = new Map<string, SessionListWireItem>([["a", { id: "a", updated_at: 2 }]]);

    const { data: after, needsRefetch } = mergeItemsIntoPages(
      before,
      items,
      DEFAULT_FILTERS,
      NO_ACTIVE,
    );

    // The pushed delta updates the visible timestamp immediately, then
    expect(after!.pages[0].data[0].updated_at).toBe(2);
    expect(needsRefetch).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-16f379c14ddd74
  it.skip("skips the refetch when only the active row's updated_at changed", () => {
    const before = data([conv("a", { updated_at: 1 }), conv("b", { updated_at: 1 })]);
    const items = new Map<string, SessionListWireItem>([["a", { id: "a", updated_at: 2 }]]);

    // "a" is the active chat — pinned in place by ActiveChatOverride.
    const { data: after, needsRefetch } = mergeItemsIntoPages(before, items, DEFAULT_FILTERS, "a");

    // The timestamp is still patched into the cache (the row stays current)...
    expect(after!.pages[0].data[0].updated_at).toBe(2);
    // ...but no refetch fires: re-sorting wouldn't move the pinned active row,
    // so the per-tick list poll the old code triggered for an actively-used
    // session is eliminated. A regression that dropped the active-row carve-out
    // would flip this back to true.
    expect(needsRefetch).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-48360fe508f07a
  it.skip("moves a bumped background root around its siblings while keeping the active row in place", () => {
    const before = data([
      conv("active", { updated_at: 10 }),
      conv("older", { updated_at: 8 }),
      conv("bumped", { updated_at: 2 }),
    ]);
    const items = new Map<string, SessionListWireItem>([
      ["bumped", { id: "bumped", updated_at: 12 }],
    ]);
    const result = mergeItemsIntoPages(before, items, DEFAULT_FILTERS, "active");
    expect(result.data!.pages[0].data.map((row) => row.id)).toEqual(["active", "bumped", "older"]);
    expect(result.needsRefetch).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-7ef469f4114843
  it.skip.each([
    { title: "renamed" },
    { labels: { triune_project: "Other" } },
    { archived: true },
    { owner: "another-owner" },
    { permission_level: 1 },
    { project_id: "another-project" },
  ])("reconciles absent filtered lists when membership fields change: %j", (change) => {
    const result = mergeItemsIntoPages(
      data([conv("a")]),
      new Map([["a", { id: "a", ...change }]]),
      DEFAULT_FILTERS,
      NO_ACTIVE,
    );
    expect(result.needsMembershipRefetch).toBe(true);
    expect(result.needsRefetch).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-1f4a347123d195
  it.skip("patches a known sub-agent's sort update without any list refetch", () => {
    const result = mergeItemsIntoPages(
      data([conv("a", { parent_session_id: "parent" })]),
      new Map([["a", { id: "a", updated_at: 2 }]]),
      DEFAULT_FILTERS,
      NO_ACTIVE,
    );
    expect(result.data!.pages[0].data[0].updated_at).toBe(2);
    expect(result.needsRefetch).toBe(false);
    expect(result.needsMembershipRefetch).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-aa3c10e0f84195
  it.skip("still resorts a branch with a parent when its sort key changes", () => {
    const branch = { source_conversation_id: "parent", kind: "fork" };
    const row = { ...conv("a", { parent_session_id: "parent" }), branch };
    const result = mergeItemsIntoPages(
      data([row]),
      new Map([["a", { id: "a", updated_at: 2 }]]),
      DEFAULT_FILTERS,
      NO_ACTIVE,
    );
    expect(result.needsRefetch).toBe(false);
  });

  it("reorders only within a provable pagination window and retains its cursor", () => {
    const before = data([
      conv("a", { updated_at: 10 }),
      conv("b", { updated_at: 5 }),
      conv("tail", { updated_at: 1 }),
    ]);
    before.pages[0].has_more = true;
    before.pages[0].last_id = "opaque-after-1";
    const local = mergeItemsIntoPages(
      before,
      new Map([["b", { id: "b", updated_at: 15 }]]),
      DEFAULT_FILTERS,
      NO_ACTIVE,
    );
    expect(local.data!.pages[0]).toMatchObject({
      first_id: "b",
      last_id: "opaque-after-1",
      has_more: true,
    });
    expect(local.data!.pages[0].data.map(({ id }) => id)).toEqual(["b", "a", "tail"]);
    expect(local.needsRefetch).toBe(false);
    const boundary = mergeItemsIntoPages(
      before,
      new Map([["tail", { id: "tail", updated_at: 15 }]]),
      DEFAULT_FILTERS,
      NO_ACTIVE,
    );
    expect(boundary.data!.pages[0].last_id).toBe("opaque-after-1");
    expect(boundary.needsRefetch).toBe(true);
    expect(boundary.needsMembershipRefetch).toBe(false);
  });

  it.each(["roots", "children"] as const)(
    "orders sidebar %s by confirmed answers while keeping status and cursors live",
    (sidebar) => {
      const before = data([
        conv("recent", { updated_at: 20, sidebar_updated_at: 20 }),
        conv("working", { updated_at: 10, sidebar_updated_at: 10 }),
        conv("tail", { updated_at: 1, sidebar_updated_at: 1 }),
      ]);
      before.pages[0].has_more = true;
      before.pages[0].last_id = "opaque-cursor";
      const apply = (current: ConversationsInfiniteData, update: SessionListWireItem) =>
        mergeItemsIntoPages(
          current,
          new Map([[update.id, update]]),
          { ...DEFAULT_FILTERS, sidebar },
          NO_ACTIVE,
        );
      const streaming = apply(before, { id: "working", updated_at: 30, status: "running" });
      expect(streaming.data!.pages[0].data.map((row) => row.id)).toEqual([
        "recent",
        "working",
        "tail",
      ]);
      expect(streaming.data!.pages[0].data[1]).toMatchObject({ updated_at: 30, status: "running" });
      expect(streaming.needsRefetch).toBe(false);

      const answered = apply(streaming.data!, { id: "working", sidebar_updated_at: 30 });
      expect(answered.data!.pages[0].data.map((row) => row.id)).toEqual([
        "working",
        "recent",
        "tail",
      ]);
      expect(answered.data!.pages[0].last_id).toBe("opaque-cursor");
      for (const late of [{ sidebar_updated_at: 10 }, { sidebar_updated_at: null }, {}]) {
        const delayed = apply(answered.data!, { id: "working", updated_at: 29, ...late });
        expect(delayed.data!.pages[0].data[0]).toMatchObject({
          id: "working",
          updated_at: 29,
          sidebar_updated_at: 30,
        });
        expect(delayed.needsRefetch).toBe(false);
      }
      expect(apply(answered.data!, { id: "tail", sidebar_updated_at: 35 }).needsRefetch).toBe(true);
    },
  );

  // TRIUNE-FULL-AUDIT-86c9659900372b
  it.skip("preserves creation order when a known root's activity changes", () => {
    const before = data([conv("a"), conv("b")]);
    const result = mergeItemsIntoPages(
      before,
      new Map([["b", { id: "b", updated_at: 12 }]]),
      { ...DEFAULT_FILTERS, sortBy: "created_at" },
      NO_ACTIVE,
    );
    expect(result.data!.pages[0].data.map(({ id }) => id)).toEqual(["a", "b"]);
    expect(result.needsRefetch).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-061880b820a94f
  it.skip("does not treat restated branch metadata as a membership change", () => {
    const branch = { source_conversation_id: "parent", kind: "fork" };
    const row = { ...conv("a"), branch };
    const before = data([row]);
    const result = mergeItemsIntoPages(
      before,
      new Map([["a", { id: "a", branch: { ...branch } }]]),
      DEFAULT_FILTERS,
      NO_ACTIVE,
    );
    expect(result.data).toBe(before);
    expect(result.needsRefetch).toBe(false);
    expect(result.needsMembershipRefetch).toBe(false);
  });
});

describe("nullsToUndefined", () => {
  // TRIUNE-FULL-AUDIT-04d0b11859706a
  it.skip("converts null values to undefined while keeping the keys", () => {
    const result = nullsToUndefined({ id: "a", runner_id: null, title: "kept" });

    // Key stays present so the merge's diff still sees the field as cleared;
    // if the key were dropped, an absent overlay couldn't clear the stale value.
    expect("runner_id" in result).toBe(true);
    expect(result.runner_id).toBeUndefined();
    // Non-null values pass through untouched.
    expect(result.title).toBe("kept");
  });

  it("converts a null permission_level to undefined (sidebar god-mode guard)", () => {
    // Sidebar treats permission_level === null as full access. A streamed null
    // must become undefined so a stream frame can never flip a row to owner.
    const result = nullsToUndefined({ id: "a", permission_level: null });

    expect(result.permission_level).toBeUndefined();
    expect(result.permission_level === null).toBe(false);
  });
});

describe("mergeItemsIntoPages project-filtered membership", () => {
  const alpha = filtersFromConversationQueryKey(["conversations", "", true, "Alpha"]);
  const unfiltered = filtersFromConversationQueryKey(["conversations", "", true]);

  // TRIUNE-FULL-AUDIT-1ca0d7e1953802
  it.skip("evicts a row relabeled OUT of the selected project and flags a refetch", () => {
    const before = data([
      conv("a", { archived: true, labels: { triune_project: "Alpha" } }),
      conv("b", { archived: true, labels: { triune_project: "Alpha" } }),
    ]);
    // A push-delta moves `a` from Alpha to Beta (full row, new labels).
    const items = new Map<string, SessionListWireItem>([
      ["a", { id: "a", archived: true, labels: { triune_project: "Beta" } }],
    ]);

    const { data: after, needsRefetch } = mergeItemsIntoPages(before, items, alpha, NO_ACTIVE);

    // `a` no longer belongs in the Alpha cache; `b` (still Alpha) stays.
    expect(after!.pages[0].data.map((c) => c.id)).toEqual(["b"]);
    expect(needsRefetch).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-9c1b89c7e3b240
  it.skip("flags a refetch when a row is relabeled INTO a project so filtered variants reconcile", () => {
    // The row lives in the unfiltered archived variant; a session moved into
    // "Alpha" isn't in the Alpha-filtered cache yet, so only a server reconcile
    // can place it. The label change here must trigger the prefix-wide refetch.
    const before = data([conv("a", { archived: true, labels: {} })]);
    const items = new Map<string, SessionListWireItem>([
      ["a", { id: "a", archived: true, labels: { triune_project: "Alpha" } }],
    ]);

    const { data: after, needsRefetch } = mergeItemsIntoPages(before, items, unfiltered, NO_ACTIVE);

    expect(after!.pages[0].data.map((c) => c.id)).toEqual(["a"]);
    expect(needsRefetch).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-528188ea384d44
  it.skip("keeps a row whose project still matches when a non-label field changes", () => {
    const before = data([
      conv("a", { archived: true, status: "idle", labels: { triune_project: "Alpha" } }),
    ]);
    const items = new Map<string, SessionListWireItem>([
      ["a", { id: "a", archived: true, status: "running", labels: { triune_project: "Alpha" } }],
    ]);

    const { data: after, needsRefetch } = mergeItemsIntoPages(before, items, alpha, NO_ACTIVE);

    // Membership holds, so the row is patched in place (not evicted), and a
    // status-only change needs no server reconcile.
    expect(after!.pages[0].data.map((c) => c.id)).toEqual(["a"]);
    expect(after!.pages[0].data[0].status).toBe("running");
    expect(needsRefetch).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-3122d71111198c
  it.skip("treats an empty-string project as 'all projects' (no membership constraint)", () => {
    // The contract: a falsy project is "all projects", not a distinct "unfiled"
    // slice (this list never requests unfiled). So gaining a label does NOT
    // evict the row — matching the request, which omits `project=` for "".
    const allProjects = filtersFromConversationQueryKey(["conversations", "", true, ""]);
    const before = data([conv("a", { archived: true, labels: {} })]);
    const items = new Map<string, SessionListWireItem>([
      ["a", { id: "a", archived: true, labels: { triune_project: "Alpha" } }],
    ]);

    const { data: after } = mergeItemsIntoPages(before, items, allProjects, NO_ACTIVE);

    expect(after!.pages[0].data.map((c) => c.id)).toEqual(["a"]);
  });
});

describe("filtersFromConversationQueryKey", () => {
  // TRIUNE-FULL-AUDIT-d382f6f4806dd4
  it.skip("parses current conversation query keys", () => {
    expect(filtersFromConversationQueryKey(["conversations", "needle", true])).toEqual({
      searchQuery: "needle",
      includeArchived: true,
    });
  });

  // TRIUNE-FULL-AUDIT-a2763fb2403d20
  it.skip("parses the project-filtered four-element key", () => {
    // The Archived picker appends `project`; the parser must accept it so the
    // rename overlay / push-delta merge don't throw when this variant is cached.
    expect(filtersFromConversationQueryKey(["conversations", "", true, "Design"])).toEqual({
      searchQuery: "",
      includeArchived: true,
      project: "Design",
    });
  });

  // TRIUNE-FULL-AUDIT-aaf9c36afe6812
  it.skip("accepts creation-order caches for live updates and optimistic mutations", () => {
    expect(
      filtersFromConversationQueryKey(["conversations", "", false, null, "mine", "created_at"]),
    ).toEqual({
      searchQuery: "",
      includeArchived: false,
      project: undefined,
      visibility: "mine",
      sortBy: "created_at",
    });
  });

  // TRIUNE-FULL-AUDIT-d08a60056e3baa
  it.skip("rejects non-canonical conversation query keys", () => {
    expect(() => filtersFromConversationQueryKey(["conversations", ""])).toThrow(
      "Invalid conversations query key",
    );
    // A non-string project element is malformed and must fail loudly.
    expect(() => filtersFromConversationQueryKey(["conversations", "", true, 5])).toThrow(
      "Invalid conversations query key",
    );
  });
});

describe("removeIdsFromPages", () => {
  // TRIUNE-FULL-AUDIT-3a2edc9355367f
  it.skip("drops matching rows and reports the removal", () => {
    const before = data([conv("a"), conv("b")], [conv("c")]);

    const { data: after, removed } = removeIdsFromPages(before, new Set(["b", "c"]));

    expect(removed).toBe(true);
    expect(after!.pages[0].data.map((r) => r.id)).toEqual(["a"]);
    expect(after!.pages[1].data).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-83e711c6733c7e
  it.skip("returns the same data reference when no id matched", () => {
    const before = data([conv("a")]);
    const { data: after, removed } = removeIdsFromPages(before, new Set(["missing"]));
    // No-op → identity preserved, no re-render.
    expect(after).toBe(before);
    expect(removed).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-6d8d30bb5f33e1
  it.skip("repairs a legacy row-ID cursor when its anchor is removed", () => {
    const before = data([conv("a"), conv("b"), conv("c")]);

    const { data: after } = removeIdsFromPages(before, new Set(["a", "c"]));

    // last_id is the `after=` anchor fetchNextPage sends; left at the
    // deleted id, the server's keyset lookup misses and the next page
    // comes back empty. first_id must track the same way.
    expect(after!.pages[0].first_id).toBe("b");
    expect(after!.pages[0].last_id).toBe("b");
  });

  // TRIUNE-FULL-AUDIT-c6f8ee39aac268
  it.skip("nulls a deleted legacy row-ID cursor on an emptied page", () => {
    const before = data([conv("a")]);

    const { data: after } = removeIdsFromPages(before, new Set(["a"]));

    // Null (not the deleted id): getNextPageParam then stops paginating
    // until the next reconcile refetch, instead of anchoring on a row
    // the server can no longer resolve.
    expect(after!.pages[0].data).toEqual([]);
    expect(after!.pages[0].first_id).toBeNull();
    expect(after!.pages[0].last_id).toBeNull();
  });
});

describe("opaque cursors after cached filtering", () => {
  // TRIUNE-FULL-AUDIT-786f5a93946136
  it.skip.each([true, false])("preserves continuation metadata with has_more=%s", (hasMore) => {
    const before = data([conv("a"), conv("b")]);
    const cursor = "eyJvZmZzZXQiOjYwfQ==/+opaque";
    before.pages[0].last_id = cursor;
    before.pages[0].has_more = hasMore;
    const partial = removeIdsFromPages(before, new Set(["b"])).data!;
    expect(partial.pages[0]).toMatchObject({ last_id: cursor, has_more: hasMore });
    expect(partial.pages[0].data.map((r) => r.id)).toEqual(["a"]);
    const empty = removeIdsFromPages(partial, new Set(["a"])).data!;
    expect(empty.pages[0]).toMatchObject({ data: [], last_id: cursor, has_more: hasMore });
  });
});

describe("collectConversationIds", () => {
  // TRIUNE-FULL-AUDIT-3462fd47b32eba
  it.skip("unions ids across query variants and dedupes", () => {
    const base = data([conv("a"), conv("b")]);
    const connected = data([conv("b"), conv("c")]);
    const ids = collectConversationIds([base, undefined, connected]);
    // Dedupe across the base + connected variants; `undefined` (unfetched
    // query) contributes nothing rather than throwing.
    expect(new Set(ids)).toEqual(new Set(["a", "b", "c"]));
    expect(ids.length).toBe(3);
  });
});

describe("overlayArchivedIntoCaches", () => {
  // TRIUNE-FULL-AUDIT-a0b138caf7db3a
  it.skip("flips the flag in an include-archived list and drops the row from a folder", () => {
    const qc = new QueryClient();
    // Sidebar/archived-view cache keeps archived rows (client filters them).
    qc.setQueryData(["conversations", "", true], data([conv("a"), conv("b")]));
    // Project folder is non-archived — an archived row no longer belongs.
    qc.setQueryData(["project-sessions", "proj"], data([conv("a")]));

    overlayArchivedIntoCaches(qc, "a", true);

    const list = qc.getQueryData<ConversationsInfiniteData>(["conversations", "", true])!;
    expect(list.pages[0].data.find((c) => c.id === "a")!.archived).toBe(true);

    const folder = qc.getQueryData<ConversationsInfiniteData>(["project-sessions", "proj"])!;
    expect(folder.pages[0].data.map((c) => c.id)).toEqual([]);
  });
});

describe("insertNewRowsIntoPages", () => {
  const candidate = (id: string, extra: Partial<Conversation> = {}) =>
    new Map<string, SessionListWireItem>([[id, { id, updated_at: 100, ...extra }]]);

  // TRIUNE-FULL-AUDIT-b84e78d097268e
  it.skip("prepends a brand-new row to the top of page 0 and reports it inserted", () => {
    const before = data([conv("a"), conv("b")]);
    const { data: after, inserted } = insertNewRowsIntoPages(
      before,
      candidate("new"),
      DEFAULT_FILTERS,
    );
    expect(after!.pages[0].data.map((c) => c.id)).toEqual(["new", "a", "b"]);
    expect(after!.pages[0].first_id).toBe("new");
    expect(inserted.map((c) => c.id)).toEqual(["new"]);
  });

  // TRIUNE-FULL-AUDIT-4fa3802164cace
  it.skip("skips a row already present (idempotent)", () => {
    const before = data([conv("new"), conv("a")]);
    const { data: after, inserted } = insertNewRowsIntoPages(
      before,
      candidate("new"),
      DEFAULT_FILTERS,
    );
    expect(after).toBe(before);
    expect(inserted).toHaveLength(0);
  });

  // TRIUNE-FULL-AUDIT-d63a3f3e1868d7
  it.skip("skips search-filtered lists (membership unknown)", () => {
    const before = data([conv("a")]);
    const { inserted } = insertNewRowsIntoPages(before, candidate("new"), {
      searchQuery: "hi",
      includeArchived: false,
    });
    expect(inserted).toHaveLength(0);
  });

  // TRIUNE-FULL-AUDIT-35ed597b55e551
  it.skip("skips an archived row in a non-archived list", () => {
    const before = data([conv("a")]);
    const { inserted } = insertNewRowsIntoPages(before, candidate("new", { archived: true }), {
      searchQuery: "",
      includeArchived: false,
    });
    expect(inserted).toHaveLength(0);
  });

  // TRIUNE-FULL-AUDIT-abf2ea3964c7b6
  it.skip("never inserts a sub-agent/child session (parent_session_id set)", () => {
    const before = data([conv("a")]);
    const { inserted } = insertNewRowsIntoPages(
      before,
      candidate("child", { parent_session_id: "parent" }),
      DEFAULT_FILTERS,
    );
    expect(inserted).toHaveLength(0);
  });

  // TRIUNE-FULL-AUDIT-2383f60e1775fe
  it.skip("skips ids the caller excludes (e.g. a session being deleted)", () => {
    const before = data([conv("a")]);
    const { inserted } = insertNewRowsIntoPages(
      before,
      candidate("gone"),
      DEFAULT_FILTERS,
      (id) => id === "gone",
    );
    expect(inserted).toHaveLength(0);
  });
});
