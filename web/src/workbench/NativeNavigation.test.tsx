// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { Folder } from "lucide-react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarDataProvider } from "@/hooks/useSidebarData";
import { useConversations } from "@/hooks/useConversations";
import type * as ConversationHooks from "@/hooks/useConversations";
import { conversation, conversationPage } from "@/test/sidebarMockHelpers";
import { Sidebar } from "@/shell/Sidebar";
import { startNativeWorkspace, useNativeSuspension } from "@/lib/nativeWorkspace";
import { WorkbenchProvider } from "./WorkbenchContext";
import {
  arrangeDockViews,
  createDockLayout,
  type DockLayout,
  type DockLayoutUpdate,
} from "./dockLayout";
import { DockWorkspace } from "./DockWorkspace";
import { navigationOffer, navigationViews } from "./NativeNavigation";
import {
  createNavigationBindings,
  NavigationContext,
  NavigationHeader,
  useNativeNavigationUsage,
  useNativeNavigationBell,
} from "./NativeNavigationBindings";

const mutations = vi.hoisted(() => ({ pin: vi.fn(), archive: vi.fn(async () => ({})) }));
vi.mock("@/hooks/useScopeCache", () => import("@/test/mockScopeCache"));
vi.mock("@/hooks/useConversations", async (original) => {
  const { conversationHooksMock } = await import("@/test/sidebarMockHelpers");
  const actual = await original<typeof ConversationHooks>();
  return {
    ...conversationHooksMock(),
    applySessionTombstones: actual.applySessionTombstones,
    usePinnedConversations: () => ({
      data: { conversations: [conversation("pin", { owner: "other" })], filterHonored: true },
      isSuccess: true,
    }),
    useTogglePinnedConversation: () => ({ mutate: mutations.pin }),
    useArchiveConversation: () => ({ mutateAsync: mutations.archive }),
  };
});
vi.mock("@/components/PermissionsModal", () => ({ PermissionsModal: () => null }));

let stop: (() => void) | undefined;
afterEach(() => {
  cleanup();
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

function fixture() {
  let layout = createDockLayout([
    { id: "doc", title: "Document", kind: "preview", resource: { path: "not-for-publication" } },
    { id: "chat", title: "Chat", kind: "conversation", resource: { conversationId: "owned" } },
  ]);
  const actions = {
    commands: [],
    openParent: vi.fn(),
    showWeb: vi.fn(),
    palette: vi.fn(),
    search: vi.fn(),
  };
  const dock = {
    get layout() {
      return layout;
    },
    onLayoutChange: (update: DockLayoutUpdate) => {
      layout = typeof update === "function" ? update(layout) : update;
    },
    renderView: () => null,
    onPinView: vi.fn(),
    onLayoutPreset: (id: Parameters<typeof arrangeDockViews>[1]) => {
      layout = arrangeDockViews(layout, id);
    },
    onOpenAction: vi.fn(),
    openActions: [
      { id: "finder", label: "Finder", icon: Folder, run: vi.fn() },
      { id: "disabled", label: "Other", icon: Folder, run: vi.fn(), disabled: true },
    ],
    navigation: actions,
  };
  return {
    dock,
    size: { width: 390, height: 760 },
    select: vi.fn(),
    close: vi.fn(async () => false),
    closing: [] as string[],
    label: "Document",
  };
}

it("binds authorized sidebar order and actions to mounted rows, including pins outside the page", async () => {
  const bindings = createNavigationBindings();
  const source = fixture();
  const openConversation = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(useConversations).mockReturnValue(
    conversationPage([
      conversation("owned", { updated_at: 20 }),
      conversation("older", { updated_at: 1 }),
    ]),
  );
  const offer = () => navigationOffer(source, bindings, source.dock.navigation);
  render(
    <QueryClientProvider client={client}>
      <SidebarDataProvider>
        <TooltipProvider>
          <MemoryRouter>
            <WorkbenchProvider value={{ openConversation, openView: vi.fn() }}>
              <NavigationContext.Provider value={bindings}>
                <Sidebar workbench open={false} onClose={vi.fn()} />
              </NavigationContext.Provider>
            </WorkbenchProvider>
          </MemoryRouter>
        </TooltipProvider>
      </SidebarDataProvider>
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(offer()?.state.sections.flatMap((group) => group.rows.map((row) => row.id))).toEqual([
      "pin",
      "owned",
      "older",
    ]),
  );
  expect(offer()?.handle({ type: "chat", id: "not-listed" })).toBe(false);
  expect(offer()?.handle({ type: "archiveChat", id: "pin" })).toBe(false);
  expect(mutations.archive).not.toHaveBeenCalled();
  act(() => {
    expect(offer()?.handle({ type: "chat", id: "pin" })).toBe(true);
    expect(offer()?.handle({ type: "pinChat", id: "owned" })).toBe(true);
  });
  expect(openConversation).toHaveBeenCalledWith("pin");
  expect(mutations.pin).toHaveBeenCalledWith({ id: "owned", pinned: true });
  act(() => {
    expect(offer()?.handle({ type: "archiveChat", id: "older" })).toBe(true);
  });
  expect(mutations.archive).toHaveBeenCalledWith({
    id: "older",
    archived: true,
    deleteWorktree: false,
  });
  act(() => {
    expect(offer()?.handle({ type: "group", id: "Pinned" })).toBe(true);
  });
  expect(offer()?.handle({ type: "chat", id: "pin" })).toBe(false);
});

it("offers the landing draft's own views without actions from the previous chat", () => {
  const source = fixture();
  const bindings = createNavigationBindings();
  bindings.list.set("chats", {
    state: { groups: [], ready: true, filters: [], filter: "mine", loading: false, more: false },
    handle: () => false,
  });
  const actions = { ...source.dock.navigation, parent: "previous" };
  const offer = () =>
    navigationOffer(
      { ...source, dock: { ...source.dock, fullScreenDraft: true } },
      bindings,
      actions,
    );
  expect(offer()).toBeNull();
  const draft = {
    id: "draft:d",
    kind: "conversation",
    title: "New chat",
    resource: { draftId: "d" },
  };
  source.dock.onLayoutChange(createDockLayout([draft]));
  const landing = offer();
  expect(landing?.state.views.panes[0].views).toMatchObject([{ id: draft.id, selected: true }]);
  expect(landing?.handle({ type: "parent", id: "previous" })).toBe(false);
  expect(landing?.handle({ type: "open", value: "main", id: "finder" })).toBe(true);
  expect(source.dock.onOpenAction).toHaveBeenCalledWith("main", source.dock.openActions[0]);
});

it("keeps the web bar until acknowledgement, preserves a dirty editor and rejects stale commands", async () => {
  const source = fixture();
  const bindings = createNavigationBindings();
  bindings.list.set("chats", {
    state: { groups: [], ready: true, filters: [], filter: "mine", loading: false, more: false },
    handle: () => false,
  });
  const messages: { epoch: string; token: string; kind: string; state: unknown }[] = [];
  let receive!: (packet: unknown) => Promise<boolean>;
  vi.stubGlobal("triuneNative", {
    kind: "ios",
    workspaceVersion: 1,
    onWorkspaceCommand(handler: typeof receive) {
      receive = handler;
      return () => {};
    },
    postWorkspace(json: string) {
      messages.push(JSON.parse(json));
    },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 390, 760),
  );
  stop = startNativeWorkspace();
  const handshake = { epoch: messages[0].epoch, v: 1 };
  await receive({ ...handshake, kind: "ready" });
  const guard = vi.fn(async () => false);
  const mounted = render(
    <NavigationContext.Provider value={bindings}>
      <DockWorkspace
        {...source.dock}
        mobileActions={{ onSearch: vi.fn(), onToggleSidebar: vi.fn(), sidebarOpen: false }}
        onBeforeClose={guard}
        renderView={(view) => <textarea aria-label={view.title} defaultValue="unsaved" />}
      />
    </NavigationContext.Provider>,
  );
  const editor = screen.getByRole("textbox", { name: "Document" });
  expect(screen.getByRole("banner")).toBeVisible();
  await waitFor(() => expect(messages.some((packet) => packet.kind === "offer")).toBe(true));
  const packet = messages.find((entry) => entry.kind === "offer")!;
  expect(JSON.stringify(packet.state)).not.toContain("not-for-publication");
  const target = { ...handshake, surface: "navigation", token: packet.token };
  await act(async () => {
    expect(await receive({ ...target, kind: "accept", accepted: true })).toBe(true);
  });
  expect(screen.queryByRole("banner")).toBeNull();
  const command = {
    ...target,
    kind: "action",
    serial: 1,
    action: { type: "close", id: "doc", value: "main" },
  };
  await act(async () => {
    expect(await receive(command)).toBe(false);
  });
  expect(guard).toHaveBeenCalledTimes(1);
  expect(editor).toHaveValue("unsaved");
  expect(await receive(command)).toBe(false);
  expect(guard).toHaveBeenCalledTimes(1);
  const suspension = renderHook(() => useNativeSuspension(true));
  expect(screen.getByRole("banner")).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Document" })).toBe(editor);
  expect(await receive({ ...command, serial: 2 })).toBe(false);
  suspension.unmount();
  expect(screen.queryByRole("banner")).toBeNull();
  mounted.unmount();
  expect(await receive({ ...command, serial: 3 })).toBe(false);
});

it("routes only current header actions and withdraws while the web popover is visible", () => {
  const source = fixture();
  source.dock.onLayoutPreset("rows");
  source.dock.onLayoutChange((current) => ({ ...current, focusedPaneId: current.panes[1].id }));
  const bindings = createNavigationBindings();
  bindings.list.set("chats", {
    state: { groups: [], ready: true, filters: [], filter: "mine", loading: false, more: false },
    handle: () => false,
  });
  const usage = vi.fn();
  const bell = vi.fn();
  const actions = { ...source.dock.navigation, parent: "parent" };
  const offer = () => navigationOffer(source, bindings, actions);
  const header = renderHook(
    ({ showing }) => {
      useNativeNavigationUsage("owned", [{ label: "5h", percent: 40, age: null }], showing, usage);
      useNativeNavigationBell(3, false, bell);
    },
    {
      initialProps: { showing: false },
      wrapper: ({ children }) => (
        <NavigationContext.Provider value={bindings}>
          <NavigationHeader.Provider value>{children}</NavigationHeader.Provider>
        </NavigationContext.Provider>
      ),
    },
  );
  expect(offer()?.state.unread).toBe(3);
  expect(offer()?.state.usage?.[0].percent).toBe(40);
  expect(offer()?.handle({ type: "parent", id: "different" })).toBe(false);
  expect(offer()?.handle({ type: "parent", id: "parent" })).toBe(true);
  expect(actions.openParent).toHaveBeenCalledWith("parent");
  expect(offer()?.handle({ type: "notifications" })).toBe(true);
  expect(bell).toHaveBeenCalledTimes(1);
  expect(offer()?.handle({ type: "usage" })).toBe(true);
  expect(usage).toHaveBeenCalledTimes(1);
  header.rerender({ showing: true });
  expect(offer()).toBeNull();
  header.unmount();
  expect(offer()?.handle({ type: "usage" })).toBe(false);
  expect(offer()?.handle({ type: "notifications" })).toBe(false);
});

it("reorders in the owning pane, validates destination, and keeps saved rows through keyboard collapse", () => {
  const source = fixture();
  const views = () => navigationViews(source);
  expect(views().handle({ type: "split", id: "doc", value: "main", detail: "right" })).toBe(false);
  expect(views().handle({ type: "move", id: "doc", value: "main", detail: "main", index: 2 })).toBe(
    false,
  );
  expect(views().handle({ type: "move", id: "doc", value: "main", detail: "main", index: 1 })).toBe(
    true,
  );
  expect(source.dock.layout.panes[0].viewIds).toEqual(["chat", "doc"]);
  expect(views().handle({ type: "layout", id: "rows" })).toBe(true);
  const target = source.dock.layout.panes[1].id;
  expect(views().handle({ type: "select", id: "doc", value: "main" })).toBe(false);
  expect(views().handle({ type: "open", id: "disabled", value: target })).toBe(false);
  expect(views().handle({ type: "open", id: "finder", value: target })).toBe(true);
  expect(source.dock.onOpenAction).toHaveBeenCalledWith(target, source.dock.openActions[0]);
  const saved: DockLayout = source.dock.layout;
  source.size.height = 420;
  expect(views().state.collapsed).toBe(true);
  expect(views().handle({ type: "layout", id: "rows" })).toBe(false);
  source.size.height = 760;
  expect(views().state.collapsed).toBe(false);
  expect(source.dock.layout).toBe(saved);
  expect(views().handle({ type: "layout", id: "single" })).toBe(true);
  source.size.width = 900;
  expect(views().handle({ type: "layout", id: "columns" })).toBe(true);
  expect(source.dock.layout.panes).toHaveLength(2);
});
