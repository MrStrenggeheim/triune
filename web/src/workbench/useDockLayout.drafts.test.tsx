// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, renderHook } from "@testing-library/react";
import { startTransition, useState } from "react";
import { flushSync } from "react-dom";
import { describe, expect, it } from "vitest";
import { addDockView, createDockLayout, dockPaneForView, type DockView } from "./dockLayout";
import { useDockLayout } from "./useDockLayout";
import { parseDockPersistence } from "./dockPersistence";

const owner = {
  id: "conversation:a",
  kind: "conversation",
  title: "A",
  resource: { conversationId: "a" },
};
const draft: DockView = {
  id: "draft:d",
  kind: "conversation",
  title: "New chat",
  resource: { draftId: "d" },
};
const scope = { accountId: "account", serverId: "server", clientId: "browser" };

const finder: DockView = { id: "finder", kind: "files", title: "Finder", resource: {} };
const nextDraft = { ...draft, id: "draft:next", resource: { draftId: "next" } };

describe("New Session layout", () => {
  it.each(["current", "hidden", "replaced"])(
    "adopts a %s draft once, without changing old layouts",
    async (destination) => {
      let raw = "";
      const storage = {
        getItem: () => raw || null,
        setItem: (_key: string, value: string) => {
          raw = value;
        },
      };
      const { result } = renderHook(() =>
        useDockLayout({ scope, storage, initialLayout: createDockLayout([owner]) }),
      );
      act(() => {
        result.current.addView({ ...finder, id: "old" }, { edge: "right" });
        result.current.saveChatLayout("a");
      });
      const original = raw;
      await act(() => result.current.openDraft(draft));
      expect(result.current.layout.views).toEqual([draft]);
      act(() => {
        result.current.addView(finder, { edge: "right" });
        result.current.addView({ ...finder, id: "second" });
        result.current.focusView(draft.id);
      });
      const submitted = result.current.draft!;
      expect(raw).toBe(original);
      expect(result.current.activeConversationId).toBeNull();
      if (destination === "hidden")
        act(() => {
          result.current.navigateConversation("a");
        });
      if (destination === "replaced") await act(() => result.current.openDraft(nextDraft));
      act(() => {
        expect(result.current.promoteConversationDraft(draft.id, "fresh", "Fresh", submitted)).toBe(
          true,
        );
        expect(result.current.promoteConversationDraft(draft.id, "fresh", "Fresh", submitted)).toBe(
          false,
        );
      });
      if (destination === "replaced") expect(result.current.layout.views).toEqual([nextDraft]);
      if (destination === "hidden") expect(result.current.activeConversationId).toBe("a");
      if (destination !== "current")
        act(() => {
          result.current.navigateConversation("fresh");
        });
      expect(result.current.activeConversationId).toBe("fresh");
      expect(result.current.layout.tree).toEqual(submitted.layout.tree);
      expect(result.current.layout.panes[1]).toEqual(submitted.layout.panes[1]);
      expect(result.current.layout.panes[0].selectedViewId).toBe("conversation:fresh");
      const saved = parseDockPersistence(raw)!;
      expect(saved.shared).toEqual(parseDockPersistence(original)!.shared);
      expect(saved.chats[0]).toEqual(parseDockPersistence(original)!.chats[0]);
      expect(raw).not.toContain("draft:");
      await act(() => result.current.openDraft(nextDraft));
      expect(result.current.layout).toEqual(createDockLayout([nextDraft]));
    },
  );

  it("keeps a private editor on cancellation and restores global pins only after adoption", async () => {
    let discard = false;
    const { result } = renderHook(() =>
      useDockLayout({
        scope,
        storage: null,
        initialLayout: createDockLayout([owner, finder]),
        onBeforeClose: () => discard,
      }),
    );
    act(() => result.current.pinView(finder.id));
    await act(() => result.current.openDraft(draft));
    expect(result.current.layout.views).toEqual([draft]);
    act(() => result.current.addView({ ...finder, kind: "preview", id: "editor" }));
    await act(() => result.current.openDraft(nextDraft));
    expect(result.current.layout.views.map((view) => view.id)).toEqual([draft.id, "editor"]);
    discard = true;
    await act(() => result.current.openDraft(nextDraft));
    expect(result.current.layout.views).toEqual([nextDraft]);
    act(() => {
      result.current.promoteConversationDraft(nextDraft.id, "fresh");
    });
    expect(result.current.layout.views.filter((view) => view.id === finder.id)).toHaveLength(1);
    expect(result.current.pinnedViewIds).toEqual([finder.id]);
  });
});

describe("pane chat draft promotion", () => {
  // TRIUNE-FULL-AUDIT-1651f6f029b5dd
  it("retains a new global owner through an intervening synchronous render", async () => {
    const paneChat = { ...owner, id: "conversation:pane", resource: { conversationId: "pane" } };
    const globalChat = {
      ...owner,
      id: "conversation:global",
      resource: { conversationId: "global" },
    };
    const layout = addDockView(createDockLayout([owner]), paneChat, { edge: "right" });
    const { result } = renderHook(() => {
      const [, render] = useState(0);
      return {
        ...useDockLayout({ scope, initialLayout: layout, storage: null }),
        render: () => render((value) => value + 1),
      };
    });
    act(() => result.current.saveChatLayout("a"));
    act(() => {
      startTransition(() => {
        void result.current.navigateConversation("global");
      });
      flushSync(() => result.current.render());
      result.current.addView(globalChat);
    });
    expect(result.current.activeConversationId).toBe("global");
    expect(result.current.layout.views.map((view) => view.id)).toEqual([globalChat.id]);
    expect(result.current.layout.panes).toHaveLength(1);
    await act(async () => {
      await result.current.navigateConversation("a");
    });
    expect(result.current.layout.views.map((view) => view.id)).toEqual([owner.id, paneChat.id]);
    expect(result.current.layout.panes).toHaveLength(2);
  });

  // TRIUNE-FULL-AUDIT-30d824ba79e541
  it.each([false, true])("retains its pane and owner when hidden=%s", async (hidden) => {
    const layout = addDockView(createDockLayout([owner]), draft, { edge: "right" });
    const { result } = renderHook(() =>
      useDockLayout({ scope, initialLayout: layout, storage: null }),
    );
    await act(async () => {
      result.current.saveChatLayout("a");
    });
    const pane = dockPaneForView(result.current.layout, draft.id)!.id;
    if (hidden)
      await act(async () => {
        await result.current.navigateConversation("b");
      });
    act(() => {
      expect(result.current.promoteConversationDraft(draft.id, "fresh", "Fresh")).toBe(true);
    });
    expect(result.current.activeConversationId).toBe(hidden ? "b" : "a");
    if (hidden) {
      expect(result.current.layout.views).not.toContainEqual(
        expect.objectContaining({ id: "conversation:fresh" }),
      );
      await act(async () => {
        await result.current.navigateConversation("a");
      });
    }
    expect(dockPaneForView(result.current.layout, "conversation:fresh")?.id).toBe(pane);
    expect(result.current.layout.panes).toHaveLength(2);
    expect(result.current.retainedViews.find((view) => view.id === draft.id)).toBeUndefined();
    expect(
      result.current.layout.views.find((view) => view.id === "conversation:fresh")?.resource,
    ).toEqual({ conversationId: "fresh" });
  });

  // TRIUNE-FULL-AUDIT-a9e97320ef09b8
  it("ignores a completion after the draft closes", async () => {
    const { result } = renderHook(() =>
      useDockLayout({ scope, initialLayout: createDockLayout([draft]), storage: null }),
    );
    await act(async () => {
      await result.current.closeView(draft.id);
    });
    act(() => {
      expect(result.current.promoteConversationDraft(draft.id, "fresh")).toBe(false);
    });
    expect(result.current.layout.views).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-84521a8353f4e2
  it("rejects a callback retained across account changes", () => {
    const { result, rerender } = renderHook(
      ({ accountId }) =>
        useDockLayout({
          scope: { ...scope, accountId },
          initialLayout: createDockLayout([draft]),
          storage: null,
        }),
      { initialProps: { accountId: "first" } },
    );
    const promote = result.current.promoteConversationDraft;
    rerender({ accountId: "second" });
    act(() => {
      expect(promote(draft.id, "fresh")).toBe(false);
    });
    expect(result.current.layout.views).toEqual([draft]);
  });

  // TRIUNE-FULL-AUDIT-98535f7768220b
  it("promotes a pinned draft once and retains its reservation", () => {
    const { result } = renderHook(() =>
      useDockLayout({
        scope,
        initialLayout: addDockView(createDockLayout([owner]), draft, { edge: "right" }),
        storage: null,
      }),
    );
    act(() => {
      result.current.pinView(draft.id);
    });
    const pane = dockPaneForView(result.current.layout, draft.id)!.id;
    act(() => {
      expect(result.current.promoteConversationDraft(draft.id, "fresh")).toBe(true);
    });
    expect(result.current.pinnedViewIds).toEqual(["conversation:fresh"]);
    expect(dockPaneForView(result.current.layout, "conversation:fresh")?.id).toBe(pane);
    act(() => {
      expect(result.current.promoteConversationDraft(draft.id, "fresh")).toBe(false);
    });
  });
});
