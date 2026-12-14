// Modified for Triune.
import { describe, expect, it } from "vitest";
import {
  addDockView,
  arrangeDockViews,
  closeDockView,
  createDockLayout,
  parseDockLayout,
  resizeDockSplit,
  type DockView,
} from "./dockLayout";
import { terminalLayoutGeometry } from "@/lib/terminalSplitLayout";
import {
  composeDockLayout,
  createDockPersistence,
  navigateDockConversation,
  parseDockPersistence,
  pinDockView,
  unpinDockView,
  applyDockLayout,
  updateDockConversationTitles,
} from "./dockPersistence";

const conversation = (id: string): DockView => ({
  id: `conversation:${id}`,
  kind: "conversation",
  title: id,
  resource: { conversationId: id },
});

it("restores temporary and legacy tabs and clears preview status across layouts when pinned", () => {
  const chat = conversation("a");
  const file: DockView = { id: "file", kind: "preview", title: "File", resource: { path: "a" } };
  const state = createDockPersistence(createDockLayout([chat, { ...file, temporary: true }]));
  const restored = parseDockPersistence(JSON.stringify(state))!;
  expect(composeDockLayout(restored).views).toEqual([chat, { ...file, temporary: true }]);

  const pinned = pinDockView(restored, file.id);
  expect(pinned.pins.views).toEqual([file]);
  expect(pinned.shared.views).toEqual([chat, file]);
  const unpinned = unpinDockView(parseDockPersistence(JSON.stringify(pinned))!, file.id);
  expect(composeDockLayout(unpinned).views).toEqual([chat, file]);
});

// TRIUNE-FULL-AUDIT-84fb0db07a19f3
it.skip("restores pinned and saved Changes tabs as Explorer without changing pane placement", () => {
  const changes: DockView = {
    id: "changes-a",
    kind: "changes",
    title: "Changes",
    resource: { workspaceId: "workspace-a", conversationId: "A" },
  };
  const layout = addDockView(createDockLayout([conversation("A")]), changes, { edge: "right" });
  const state = pinDockView(createDockPersistence(layout), changes.id);
  const restored = parseDockPersistence(JSON.stringify(state))!;
  expect(restored.focusedViewId).toBe(state.focusedViewId);
  expect(restored.pins.panes).toEqual(state.pins.panes);
  expect(restored.pinFrame?.tree).toEqual(state.pinFrame?.tree);
  expect(restored.pins.views).toEqual([
    {
      ...changes,
      kind: "files",
      title: "Finder",
      resource: { ...changes.resource, changesOnly: true },
    },
  ]);
  expect(parseDockPersistence(JSON.stringify(restored))).toEqual(restored);
});

describe("conversation title batches", () => {
  it("follows a nested session's late titles and preserves custom tab labels", () => {
    const views = [
      { ...conversation("child"), title: "Conversation" },
      { ...conversation("other"), title: "My saved label" },
      { ...conversation("custom"), title: "Conversation", followsSessionTitle: false },
    ];
    const state = createDockPersistence(createDockLayout(views));
    const titles = new Map(
      views.map((view) => [String(view.resource.conversationId), "First title"]),
    );
    const first = updateDockConversationTitles(state, titles, true);
    const late = updateDockConversationTitles(first, new Map([["child", "New title"]]), true);
    expect(late.shared.views.map((view) => view.title)).toEqual([
      "New title",
      "My saved label",
      "Conversation",
    ]);
    expect(late.shared.panes).toBe(state.shared.panes);
    expect(late.shared.views[0].resource).toBe(state.shared.views[0].resource);
    expect(updateDockConversationTitles(late, new Map([["custom", "Listed title"]]))).toBe(late);
  });
  // TRIUNE-FULL-AUDIT-5c74b4ee302516
  it.skip("updates shared, saved and pinned occurrences without changing geometry or unrelated resources", () => {
    const original = addDockView(createDockLayout([conversation("A")]), conversation("B"), {
      edge: "right",
    });
    const pinned = pinDockView(createDockPersistence(original), "conversation:B");
    const unchanged = { conversationId: "C", layout: createDockLayout([conversation("C")]) };
    const state = { ...pinned, chats: [...pinned.chats, unchanged] };
    const titles = new Map([
      ["A", "Latest A"],
      ["B", "Latest B"],
      ["missing", "Ignore"],
    ]);
    const next = updateDockConversationTitles(state, titles);
    for (const layout of [
      next.shared,
      next.pins,
      next.pinFrame!,
      ...next.chats.map((chat) => chat.layout),
    ]) {
      for (const item of layout.views) {
        const id = item.resource.conversationId as string;
        expect(item.title).toBe(titles.get(id) ?? id);
      }
    }
    expect(composeDockLayout(next).tree).toBe(composeDockLayout(state).tree);
    expect(next.shared.panes).toBe(state.shared.panes);
    expect(next.pins.panes).toBe(state.pins.panes);
    expect(next.pinFrame!.tree).toBe(state.pinFrame!.tree);
    expect(next.chats.at(-1)).toBe(unchanged);
    expect(next.shared.views[0].resource).toBe(state.shared.views[0].resource);
    expect(next.activeConversationId).toBe(state.activeConversationId);
    expect(parseDockPersistence(JSON.stringify(next))).toEqual(next);
    expect(updateDockConversationTitles(next, titles)).toBe(next);
    expect(updateDockConversationTitles(next, new Map())).toBe(next);
  });
});

function rectangle(layout: ReturnType<typeof createDockLayout>, id: string) {
  const pane = layout.panes.find((item) => item.viewIds.includes(id))!;
  const { key: _key, ...rect } = terminalLayoutGeometry(layout.tree!).panes.find(
    (item) => item.key === pane.id,
  )!;
  return rect;
}

describe("pins preserve their layout geometry", () => {
  // TRIUNE-FULL-AUDIT-3de44610bfed77
  it.skip.each(["left", "right", "top", "bottom"] as const)(
    "keeps a %s pin in its exact rectangle through navigation, resize and unpin",
    (edge) => {
      const original = resizeDockSplit(
        addDockView(createDockLayout([conversation("A")]), explorer, { edge }),
        [],
        0.65,
      );
      let state = pinDockView(createDockPersistence(original), explorer.id);
      expect(composeDockLayout(state)).toEqual(original);
      const reserved = rectangle(original, explorer.id);
      state = navigateDockConversation(state, "B");
      expect(rectangle(composeDockLayout(state), explorer.id)).toEqual(reserved);
      expect(
        composeDockLayout(state)
          .views.map((view) => view.id)
          .sort(),
      ).toEqual(["conversation:B", "explorer"]);
      const resized = resizeDockSplit(composeDockLayout(state), [], 0.4);
      state = applyDockLayout(state, resized);
      expect(composeDockLayout(state)).toEqual(resized);
      state = navigateDockConversation(state, "A");
      expect(rectangle(composeDockLayout(state), explorer.id)).toEqual(
        rectangle(resized, explorer.id),
      );
      const beforeUnpin = composeDockLayout(state);
      state = unpinDockView(state, explorer.id);
      expect(composeDockLayout(state)).toEqual(beforeUnpin);
      expect(state.pins.views).toEqual([]);
      expect(parseDockPersistence(JSON.stringify(state))).toEqual(state);
    },
  );

  // TRIUNE-FULL-AUDIT-b72c6e736f958b
  it.skip("retains nested pins and valid empty drop slots when another chat has fewer panes", () => {
    let original = addDockView(createDockLayout([conversation("A")]), explorer, { edge: "right" });
    original = addDockView(
      original,
      { ...explorer, id: "lower" },
      { paneId: "main", edge: "bottom" },
    );
    let state = createDockPersistence(original);
    state = pinDockView(pinDockView(state, "explorer"), "lower");
    expect(composeDockLayout(state)).toEqual(original);
    state = navigateDockConversation(state, "B");
    const b = composeDockLayout(state);
    expect(parseDockLayout(b)).toEqual(b);
    for (const id of ["explorer", "lower"])
      expect(rectangle(b, id)).toEqual(rectangle(original, id));
    expect(b.views.some((view) => view.id === "conversation:A")).toBe(false);
    const restored = parseDockPersistence(JSON.stringify(state))!;
    expect(composeDockLayout(restored)).toEqual(b);
  });

  // TRIUNE-FULL-AUDIT-151f179d57ce2e
  it.skip("preserves a pinned tab in its existing group instead of inventing a second pane", () => {
    const original = createDockLayout([conversation("A"), explorer]);
    let state = pinDockView(createDockPersistence(original), "explorer");
    expect(composeDockLayout(state)).toEqual(original);
    state = navigateDockConversation(state, "B");
    const b = composeDockLayout(state);
    expect(b.panes).toHaveLength(1);
    expect(b.panes[0].viewIds).toEqual(["conversation:B", "explorer"]);
    state = applyDockLayout(state, closeDockView(b, "explorer"));
    expect(composeDockLayout(state).views.map((view) => view.id)).toEqual(["conversation:B"]);
    expect(state.pins.views).toEqual([]);
  });
});
const explorer: DockView = {
  id: "explorer",
  kind: "explorer",
  title: "Finder",
  resource: { path: "/original", hostId: "host-a" },
};

describe("automatic conversation layout migration", () => {
  // TRIUNE-FULL-AUDIT-a73cc201297be3
  it.skip("renames a saved Explorer tab without changing its ID, scope or placement", () => {
    const files = {
      ...explorer,
      kind: "files",
      title: "Explorer",
      resource: { changesOnly: true },
    };
    const layout = createDockLayout([files]);
    const saved = pinDockView(createDockPersistence(layout), files.id);
    const restored = parseDockPersistence(JSON.stringify(saved))!;
    expect(composeDockLayout(restored)).toEqual({
      ...layout,
      views: [{ ...files, title: "Finder" }],
    });
    expect(restored.pins.views).toEqual([{ ...files, title: "Finder" }]);
  });
  // TRIUNE-FULL-AUDIT-dd8c3c06c11b67
  it.skip("restores pinned Search views as Explorer in the original pane", () => {
    const search = {
      ...explorer,
      kind: "search",
      title: "Search",
      resource: { ...explorer.resource, kind: "search" },
    };
    const layout = addDockView(createDockLayout([conversation("A")]), search, { edge: "right" });
    const saved = pinDockView(createDockPersistence(layout), search.id);
    const restored = parseDockPersistence(JSON.stringify(saved))!;
    const expected = {
      ...search,
      kind: "files",
      title: "Finder",
      resource: { ...search.resource, kind: "files", changesOnly: false },
    };
    expect(restored.pins.views).toContainEqual(expected);
    expect(composeDockLayout(restored)).toEqual({
      ...layout,
      views: [conversation("A"), expected],
    });
  });
  // TRIUNE-FULL-AUDIT-eb900563140af1
  it.skip("applies a preset with global pins to only the selected session, including empty panes on reload", () => {
    const a = addDockView(createDockLayout([conversation("A")]), explorer, { edge: "right" });
    const state = pinDockView(createDockPersistence(a), explorer.id);
    const b = navigateDockConversation(state, "B");
    const preset = arrangeDockViews(composeDockLayout(b), "thirds");
    const saved = applyDockLayout(b, preset, true);
    const restored = parseDockPersistence(JSON.stringify(saved))!;
    expect(composeDockLayout(restored)).toEqual(preset);
    expect(composeDockLayout(navigateDockConversation(restored, "A"))).toEqual(a);
    const altered = applyDockLayout(restored, resizeDockSplit(preset, [], 0.4));
    expect(composeDockLayout(navigateDockConversation(altered, "A"))).toEqual(a);
    expect(composeDockLayout(altered).tree).toEqual(resizeDockSplit(preset, [], 0.4).tree);
  });
  // TRIUNE-FULL-AUDIT-64185c6288c906
  it.skip.each([null, "A"])(
    "migrates the legacy shared arrangement for owner %s without losing saved B or pins",
    (activeConversationId) => {
      const shared = resizeDockSplit(
        addDockView(createDockLayout([conversation("A")]), explorer, { edge: "right" }),
        [],
        0.65,
      );
      const b = createDockLayout([conversation("B")]);
      const pins = createDockLayout([{ ...explorer, id: "pinned" }]);
      const legacy = {
        ...createDockPersistence(),
        automaticChatLayouts: undefined,
        shared,
        chats: [{ conversationId: "B", layout: b }],
        pins,
        activeConversationId,
      };
      const migrated = parseDockPersistence(JSON.stringify(legacy))!;
      expect(migrated.activeConversationId).toBe("A");
      expect(migrated.chats.find((chat) => chat.conversationId === "A")?.layout).toEqual(shared);
      expect(migrated.chats.find((chat) => chat.conversationId === "B")?.layout).toEqual(b);
      expect(migrated.pins).toEqual(pins);
      expect(migrated.shared).toEqual(shared);
      expect(parseDockPersistence(JSON.stringify(migrated))).toEqual(migrated);
      expect(
        composeDockLayout(navigateDockConversation(migrated, "B")).views.map((view) => view.id),
      ).toEqual(["conversation:B", "pinned"]);
    },
  );

  // TRIUNE-FULL-AUDIT-1927b0bda13d6b
  it.skip("keeps an explicitly saved active arrangement and also preserves an unsaved shared owner", () => {
    const shared = createDockLayout([conversation("A"), explorer]);
    const b = createDockLayout([conversation("B")]);
    const legacy = {
      ...createDockPersistence(),
      automaticChatLayouts: undefined,
      shared,
      chats: [{ conversationId: "B", layout: b }],
      activeConversationId: "B",
    };
    const migrated = parseDockPersistence(JSON.stringify(legacy))!;
    expect(migrated.activeConversationId).toBe("B");
    expect(composeDockLayout(migrated)).toEqual(b);
    expect(composeDockLayout(navigateDockConversation(migrated, "A"))).toEqual(shared);
  });

  // TRIUNE-FULL-AUDIT-38ae75437325fe
  it.skip("never replaces an explicit owner snapshot with a legacy shared arrangement", () => {
    const shared = createDockLayout([conversation("A"), explorer]);
    const saved = createDockLayout([conversation("A")]);
    const legacy = {
      ...createDockPersistence(),
      automaticChatLayouts: undefined,
      shared,
      chats: [{ conversationId: "A", layout: saved }],
      activeConversationId: "A",
    };
    const migrated = parseDockPersistence(JSON.stringify(legacy))!;
    expect(composeDockLayout(migrated)).toEqual(saved);
    expect(migrated.shared).toEqual(shared);
  });
});
