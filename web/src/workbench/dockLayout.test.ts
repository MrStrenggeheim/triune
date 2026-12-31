// Modified for Triune.
import { describe, expect, it } from "vitest";
import { terminalLayoutGeometry, terminalLayoutKeys } from "@/lib/terminalSplitLayout";
import {
  addDockView,
  arrangeDockViews,
  closeDockView,
  createDockLayout,
  dockPaneForView,
  focusDockPane,
  moveDockView,
  parseDockLayout,
  reorderDockView,
  resizeDockSplit,
  sameDockResource,
  selectDockView,
  type DockView,
  type DockLayout,
} from "./dockLayout";
import {
  applyDockLayout,
  composeDockLayout,
  createDockPersistence,
  dockStorageKey,
  parseDockPersistence,
  pinDockView,
  retainedDockViews,
  saveDockChatLayout,
  unpinDockView,
} from "./dockPersistence";

const view = (id: string, kind = "editor"): DockView => ({
  id,
  kind,
  title: id,
  resource: { workspaceId: "workspace", path: `/${id}` },
});

describe("dock layout operations", () => {
  it("restores older chat file tabs in the shared viewer without changing their source", () => {
    const request = {
      sessionId: "chat-a",
      attachment: { file_id: "original", filename: "notes.md" },
    };
    const saved = createDockPersistence(
      createDockLayout([
        {
          id: "old",
          kind: "attachment-preview",
          title: "notes.md",
          resource: { request, identity: "old-key" },
        },
      ]),
    );
    const restored = parseDockPersistence(JSON.stringify(saved))!;
    expect(composeDockLayout(restored).views).toEqual([
      {
        id: "old",
        kind: "preview",
        title: "notes.md",
        resource: {
          attachment: request,
          conversationId: "chat-a",
          path: "attachment://file/original/notes.md",
        },
      },
    ]);
    expect(parseDockPersistence(JSON.stringify(restored))).toEqual(restored);
  });
  it("replaces a temporary tab in its own pane and slot, preserving other tabs and panes", () => {
    const preview = (id: string): DockView => ({ ...view(id, "preview"), temporary: true });
    const initial = addDockView(createDockLayout([view("Finder", "files")]), preview("first"), {
      edge: "right",
    });
    const pane = dockPaneForView(initial, "first")!;
    const replaced = addDockView(initial, preview("second"), { paneId: pane.id });
    expect(replaced.tree).toBe(initial.tree);
    expect(replaced.panes[0]).toBe(initial.panes[0]);
    expect(dockPaneForView(replaced, "second")).toEqual({
      ...pane,
      selectedViewId: "second",
      viewIds: ["second"],
    });
    expect(replaced.views.map((item) => item.id)).toEqual(["Finder", "second"]);

    const withTabs = addDockView(replaced, view("third"), { paneId: pane.id });
    const kept = addDockView(withTabs, view("second", "preview"));
    expect(addDockView(kept, preview("second"))).toBe(kept);
    const next = addDockView(kept, preview("fourth"), { paneId: pane.id, index: 1 });
    const final = addDockView(next, preview("fifth"), { paneId: pane.id });
    expect(dockPaneForView(final, "fifth")?.viewIds).toEqual(["second", "fifth", "third"]);
    expect(final.views.find((item) => item.id === "second")?.temporary).toBeUndefined();
  });

  it("keeps explicitly moved previews and preserves tabs when a preset combines preview panes", () => {
    const first = { ...view("first", "preview"), temporary: true } as const;
    const second = { ...view("second", "preview"), temporary: true } as const;
    const split = addDockView(createDockLayout([first]), second, { edge: "right" });
    const moved = moveDockView(split, second.id, { paneId: "main" });
    const arranged = arrangeDockViews(split, "single");
    for (const layout of [moved, arranged]) {
      expect(layout.panes[0].viewIds).toEqual(["first", "second"]);
      expect(layout.views.filter((item) => item.temporary)).toEqual([first]);
    }
  });

  it("keeps a reordered preview without activating it or changing drag-to-move behavior", () => {
    const preview = { ...view("notes", "preview"), temporary: true } as const;
    const tabs = createDockLayout([view("chat", "conversation"), view("finder", "files"), preview]);
    const reordered = reorderDockView(tabs, "notes", 1);
    expect(reordered.panes[0]).toMatchObject({
      viewIds: ["chat", "notes", "finder"],
      selectedViewId: "chat",
    });
    expect(reordered.views[2].temporary).toBeUndefined();
    expect(reordered.views[2].resource).toBe(preview.resource);
    expect(moveDockView(tabs, "notes", { index: 1 }).panes[0].selectedViewId).toBe("notes");
    for (const index of [-1, 1, 1.5, 3]) {
      expect(reorderDockView(reordered, "notes", index)).toBe(reordered);
    }
  });

  // TRIUNE-FULL-AUDIT-9198bfbb310abd
  it.skip.each([0, 1, 3, 5])("arranges all %i open views and retains their identities", (count) => {
    const views = Array.from({ length: count }, (_, index) => view(String(index)));
    const original = createDockLayout(views);
    let layout = arrangeDockViews(original, "thirds");
    expect(layout.panes.map((pane) => pane.viewIds)).toEqual(
      [views.slice(0, 1), views.slice(1, 2), views.slice(2)].map((group) =>
        group.map((item) => item.id),
      ),
    );
    for (const preset of ["grid", "single", "columns", "rows", "thirds"] as const) {
      layout = arrangeDockViews(layout, preset);
      expect(layout.views).toBe(original.views);
      expect(layout.panes.flatMap((pane) => pane.viewIds)).toEqual(views.map((item) => item.id));
      expect(parseDockLayout(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
    }
  });

  // TRIUNE-FULL-AUDIT-4841e3f249e27f
  it.skip.each([false, true])(
    "moves only adjacent edges in either equivalent split tree (%s)",
    (firstGrouped) => {
      const layout = arrangeDockViews(
        createDockLayout(["a", "b", "c"].map((id) => view(id))),
        "thirds",
      );
      const [a, b, c] = layout.panes.map((pane) => pane.id);
      if (firstGrouped)
        layout.tree = {
          axis: "columns",
          ratio: 2 / 3,
          children: [{ axis: "columns", ratio: 0.5, children: [a, b] }, c],
        };
      const widths = (target: DockLayout) =>
        terminalLayoutGeometry(target.tree!).panes.map(
          (pane) => Math.round(pane.width * 100) / 100,
        );
      expect(
        widths(resizeDockSplit(layout, firstGrouped ? [0] : [], firstGrouped ? 0.6 : 0.4)),
      ).toEqual([40, 26.67, 33.33]);
      expect(
        widths(resizeDockSplit(layout, firstGrouped ? [] : [1], firstGrouped ? 0.6 : 0.4)),
      ).toEqual([33.33, 26.67, 40]);
      const limited = resizeDockSplit(layout, firstGrouped ? [0] : [], 1);
      expect(widths(limited)).toEqual([53.33, 13.33, 33.33]);
      expect(parseDockLayout(limited)).toBe(limited);
    },
  );

  // TRIUNE-FULL-AUDIT-7f8daba7fe1e59
  it.skip("holds nested parallel boundaries fixed across perpendicular splits", () => {
    const layout = arrangeDockViews(createDockLayout(), "grid");
    const before = terminalLayoutGeometry(layout.tree!).panes;
    layout.tree = { axis: "columns", ratio: 0.25, children: ["side", layout.tree!] };
    const after = terminalLayoutGeometry(resizeDockSplit(layout, [], 0.35).tree!).panes;
    expect(after.slice(1).map((rect) => [rect.left, rect.top, rect.width, rect.height])).toEqual(
      before.map((rect) => [
        rect.left === 0 ? 35 : 62.5,
        rect.top,
        rect.left === 0 ? 27.5 : 37.5,
        rect.height,
      ]),
    );
  });
  // TRIUNE-FULL-AUDIT-c4e68397cee4b5
  it.skip("keeps selecting the same focused view idempotent while preserving explicit pane focus", () => {
    const layout = addDockView(createDockLayout([view("a"), view("b")]), view("c"), {
      edge: "right",
    });
    expect(selectDockView(layout, "c")).toBe(layout);
    expect(selectDockView(layout, "c", false)).toBe(layout);
    expect(selectDockView(layout, "a", false)).toBe(layout);
    const focused = selectDockView(layout, "a");
    expect(focused.focusedPaneId).toBe("main");
    expect(selectDockView(focused, "a")).toBe(focused);
    expect(selectDockView(focused, "b").panes[0].selectedViewId).toBe("b");
  });

  // TRIUNE-FULL-AUDIT-269f0336a4adf3
  it.skip("moves the same view through recursive splits, reorders tabs and collapses empty panes", () => {
    let layout = createDockLayout([view("a"), view("b"), view("c")]);
    layout = moveDockView(layout, "c", { paneId: "main", index: 0 });
    expect(layout.panes[0].viewIds).toEqual(["c", "a", "b"]);
    const original = layout.views.find((item) => item.id === "a");
    layout = moveDockView(layout, "a", { paneId: "main", edge: "right" });
    layout = moveDockView(layout, "b", { paneId: "main", edge: "bottom" });
    expect(layout.tree).toEqual({
      axis: "columns",
      ratio: 0.5,
      children: [{ axis: "rows", ratio: 0.5, children: ["main", "pane-2"] }, "pane-1"],
    });
    expect(parseDockLayout(layout)).toBe(layout);
    layout = moveDockView(layout, "a", { paneId: "pane-2", index: 0 });
    expect(layout.views.find((item) => item.id === "a")).toBe(original);
    expect(layout.panes.find((pane) => pane.id === "pane-2")?.viewIds).toEqual(["a", "b"]);
    expect(layout.tree).toEqual({ axis: "rows", ratio: 0.5, children: ["main", "pane-2"] });
    expect(new Set(layout.views.map((item) => item.id)).size).toBe(3);
    expect(parseDockLayout(layout)).toBe(layout);
  });

  // TRIUNE-FULL-AUDIT-12ea6d7f405d8a
  it.skip("splits at all edges and allows repeated axes", () => {
    for (const edge of ["left", "right", "top", "bottom"] as const) {
      const layout = addDockView(createDockLayout([view("a")]), view("b"), { edge });
      expect(terminalLayoutKeys(layout.tree!)).toEqual(
        edge === "left" || edge === "top" ? ["pane-1", "main"] : ["main", "pane-1"],
      );
    }
    let layout = createDockLayout([view("a")]);
    for (let index = 0; index < 6; index += 1)
      layout = addDockView(layout, view(`extra-${index}`), { edge: "right" });
    expect(layout.panes).toHaveLength(7);
    expect(parseDockLayout(layout)).toBe(layout);
  });

  // TRIUNE-FULL-AUDIT-d1baa69a589fdd
  it.skip("preserves each pane's selected tab when only focus changes", () => {
    let layout = createDockLayout([view("a"), view("b")]);
    layout = addDockView(layout, view("c"), { edge: "right" });
    layout = selectDockView(layout, "b", false);
    expect(layout.focusedPaneId).toBe("pane-1");
    expect(layout.panes.map((pane) => pane.selectedViewId)).toEqual(["b", "c"]);
    const focused = focusDockPane(layout, "main");
    expect(focused.panes).toBe(layout.panes);
    expect(focusDockPane(focused, "missing")).toBe(focused);
  });

  // TRIUNE-FULL-AUDIT-8a5fc8e6241a2f
  it.skip("closes presentation, chooses a neighboring tab and gives empty pane space to its sibling", () => {
    const shell = view("shell", "terminal");
    let layout = createDockLayout([view("a"), shell, view("c")]);
    layout = selectDockView(layout, "shell");
    layout = closeDockView(layout, "shell");
    expect(layout.panes[0].selectedViewId).toBe("c");
    expect(shell.resource).toEqual({ workspaceId: "workspace", path: "/shell" });
    layout = addDockView(layout, view("d"), { edge: "top" });
    layout = closeDockView(layout, "d");
    expect(layout.tree).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
    layout = closeDockView(closeDockView(layout, "a"), "c");
    expect(layout).toEqual(createDockLayout());
  });

  // TRIUNE-FULL-AUDIT-5a3e38fcac0800
  it.skip("clamps nested resizing, guards invalid paths and maps percentages", () => {
    let layout = addDockView(createDockLayout([view("a")]), view("b"), { edge: "right" });
    layout = addDockView(layout, view("c"), { edge: "bottom" });
    layout = resizeDockSplit(layout, [], 0.6);
    layout = resizeDockSplit(layout, [1], 0.95);
    const panes = terminalLayoutGeometry(layout.tree!).panes;
    expect(panes.map(({ width }) => width)).toEqual([60, 40, 40]);
    for (const [index, height] of [100, 80, 20].entries())
      expect(panes[index].height).toBeCloseTo(height);
    for (const path of [[4], [-1], [1, 0, 1]])
      expect(resizeDockSplit(layout, path, 0.3)).toBe(layout);
    expect(parseDockLayout(resizeDockSplit(layout, [], Number.NaN))).toBeDefined();
  });

  // TRIUNE-FULL-AUDIT-ad991c7e7ea4af
  it.skip("rejects conflicting stable IDs while permitting distinct views of the same resource", () => {
    const a = view("a");
    const layout = createDockLayout([a]);
    expect(addDockView(layout, { ...a })).toMatchObject({ views: [a] });
    expect(() => addDockView(layout, { ...a, resource: { path: "/different" } })).toThrow(
      "collision",
    );
    expect(() => addDockView(layout, { ...a, kind: "terminal" })).toThrow("collision");
    expect(addDockView(layout, { ...a, id: "second" }).views).toHaveLength(2);
    expect(
      sameDockResource(
        { ...a, resource: { b: 2, a: { c: 3 } } },
        { ...a, resource: { a: { c: 3 }, b: 2 } },
      ),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-cbab22cafe7e18
  it.skip("rejects corrupt or unserializable data without replacing a missing resource reference", () => {
    const layout = createDockLayout([view("missing-host")]);
    expect(parseDockLayout(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const invalid of [
      null,
      { ...layout, version: 2 },
      { ...layout, views: [...layout.views, ...layout.views] },
      { ...layout, tree: "absent" },
      { ...layout, focusedPaneId: "absent" },
      { ...layout, panes: [{ ...layout.panes[0], viewIds: ["missing-host", "missing-host"] }] },
      { ...layout, panes: [{ ...layout.panes[0], selectedViewId: "absent" }] },
      { ...layout, tree: { axis: "columns", ratio: 0.5, children: ["main", "main"] } },
      ...[undefined, () => {}, BigInt(1), Number.NaN, new Date(), circular].map((value) => ({
        ...layout,
        views: [{ ...layout.views[0], resource: { value } }],
      })),
    ])
      expect(parseDockLayout(invalid)).toBeUndefined();
    expect(moveDockView(layout, "missing-host", { paneId: "absent" })).toBe(layout);
    expect(moveDockView(layout, "missing-host", { paneId: "main", edge: "right" })).toBe(layout);
  });
});

describe("shared, per-chat and global pin persistence", () => {
  // TRIUNE-FULL-AUDIT-964c6666f312b7
  it.skip("reserves pins across A/B/A without altering saved A or the Explorer target", () => {
    const shared = createDockLayout([view("b", "conversation"), view("explorer", "explorer")]);
    let state = createDockPersistence(shared);
    state = saveDockChatLayout(state, "A");
    const a = resizeDockSplit(
      addDockView(createDockLayout([view("a", "conversation")]), view("diff", "diff"), {
        edge: "right",
      }),
      [],
      0.6,
    );
    state = applyDockLayout(state, a);
    const savedA = state.chats[0].layout;
    state = { ...state, activeConversationId: "B", focusedViewId: null };
    state = pinDockView(state, "explorer");
    state = { ...state, activeConversationId: "A" };
    const restored = composeDockLayout(state);
    expect(state.chats[0].layout).toBe(savedA);
    expect(restored.views.map((item) => item.id)).toEqual(["a", "diff", "explorer"]);
    expect(
      terminalLayoutGeometry(restored.tree!).panes.map(({ left, width }) => [left, width]),
    ).toEqual([[0, 100]]);
    expect(restored.views.find((item) => item.id === "explorer")).toEqual(shared.views[1]);
    expect(parseDockPersistence(JSON.stringify(state))).toEqual(state);
    expect(composeDockLayout(parseDockPersistence(JSON.stringify(state))!)).toEqual(restored);
  });

  // TRIUNE-FULL-AUDIT-70e2b6c469511c
  it.skip("handles same view and pane IDs deterministically and rejects resource collisions", () => {
    const layout = createDockLayout([view("a"), view("explorer")], "main");
    let state = pinDockView(createDockPersistence(layout), "explorer");
    const composed = composeDockLayout(state);
    expect(composed.panes.map((pane) => pane.id)).toEqual(["main"]);
    expect(composed.views.map((item) => item.id)).toEqual(["a", "explorer"]);
    expect(parseDockLayout(composed)).toBe(composed);
    state = applyDockLayout(state, composed);
    expect(composeDockLayout(state)).toEqual(composed);
    const conflicting = {
      ...state,
      chats: [
        {
          conversationId: "other",
          layout: createDockLayout([{ ...view("explorer"), resource: { path: "/other" } }]),
        },
      ],
    };
    expect(() => retainedDockViews(conflicting)).toThrow("collision");
    expect(parseDockPersistence(JSON.stringify(conflicting))).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-cd7fbabc959f79
  it.skip("unpins into the current arrangement with the same ID, and persists global moves and resizing", () => {
    let state = pinDockView(
      createDockPersistence(
        addDockView(createDockLayout([view("a")]), view("explorer"), { edge: "right" }),
      ),
      "explorer",
      "right",
    );
    let layout = resizeDockSplit(composeDockLayout(state), [], 0.6);
    state = applyDockLayout(state, layout);
    expect(state.pinRatio).toBeCloseTo(0.4);
    layout = moveDockView(composeDockLayout(state), "explorer", { paneId: "main", edge: "left" });
    state = applyDockLayout(state, layout);
    expect(state.pinEdge).toBe("left");
    const resource = state.pins.views[0];
    state = unpinDockView(state, "explorer");
    expect(state.pins.views).toHaveLength(0);
    expect(composeDockLayout(state).views.filter((item) => item.id === "explorer")).toEqual([
      resource,
    ]);
    expect(dockPaneForView(composeDockLayout(state), "explorer")).toBeDefined();
  });

  // TRIUNE-FULL-AUDIT-ad3ceff85badae
  it.skip("keeps a pinned tab in its local group; close does not resurrect the local duplicate", () => {
    let state = pinDockView(
      createDockPersistence(createDockLayout([view("a"), view("explorer")])),
      "explorer",
    );
    const moved = moveDockView(composeDockLayout(state), "explorer", { paneId: "main", index: 0 });
    state = applyDockLayout(state, moved);
    expect(composeDockLayout(state).panes).toHaveLength(1);
    expect(state.pinEdge).toBe("right");
    state = applyDockLayout(state, closeDockView(composeDockLayout(state), "explorer"));
    expect(composeDockLayout(state).views.map((item) => item.id)).toEqual(["a"]);
  });

  // TRIUNE-FULL-AUDIT-72a8c1c5809211
  it.skip("isolates all scope dimensions and rejects malformed versions and duplicate chat saves", () => {
    const scope = { accountId: "a:b", serverId: "server", clientId: "client" };
    const key = dockStorageKey(scope);
    for (const dimension of ["accountId", "serverId", "clientId"] as const)
      expect(dockStorageKey({ ...scope, [dimension]: "other" })).not.toBe(key);
    expect(dockStorageKey({ accountId: "a", serverId: "b:server", clientId: "client" })).not.toBe(
      key,
    );
    expect(() => dockStorageKey({ ...scope, clientId: "" })).toThrow();
    let state = createDockPersistence(createDockLayout([view("a")]));
    state = saveDockChatLayout(state, "__proto__");
    state = saveDockChatLayout(state, "__proto__");
    expect(state.chats).toHaveLength(1);
    expect(parseDockPersistence(JSON.stringify(state))).toEqual(state);
    for (const raw of [
      "bad json",
      "null",
      JSON.stringify({ ...state, version: 2 }),
      JSON.stringify({ ...state, chats: [...state.chats, ...state.chats] }),
      JSON.stringify({ ...state, pinRatio: 0.99 }),
    ])
      expect(parseDockPersistence(raw)).toBeUndefined();
  });
});
