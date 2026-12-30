// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkbenchBindingsProps } from "./WorkbenchBindings";
import type { ResourceViewProps } from "./ResourceView";
import { useContext, type ContextType } from "react";
import { AttachmentPreviewContext } from "@/components/ChatAttachment";
import { ContextReferenceNavigationContext } from "@/lib/contextReferenceNavigation";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarDataProvider } from "@/hooks/useSidebarData";
import { sidebarConfig } from "@/lib/sidebarConfig";
import { conversationRegistry } from "@/store/conversationRegistry";
import { initChatStore } from "@/store/chatStore";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import { WorkbenchShell } from "./WorkbenchShell";
import { LandingDockContext } from "@/shell/NewChatDialog";
import { useWorkbench } from "./WorkbenchContext";
import { CONVERSATION_DRAG_MIME } from "./DockWorkspace";
import { getSessionDraft, setSessionDraft } from "@/lib/sessionDrafts";
import {
  composeDockLayout,
  dockStorageKey,
  parseDockPersistence,
  updateDockConversationTitles,
} from "./dockPersistence";
import type * as DockHookModule from "./useDockLayout";
import type * as OpenLocationModule from "./OpenLocationDialog";
import type * as DockPersistenceModule from "./dockPersistence";
import type * as HostModule from "@/lib/host";

const observed = vi.hoisted(() => ({
  commands: undefined as WorkbenchBindingsProps["commands"],
  dock: null as ReturnType<typeof DockHookModule.useDockLayout> | null,
  workbench: null as ReturnType<typeof useWorkbench>,
  references: null as ContextType<typeof ContextReferenceNavigationContext>,
  finder: undefined as ResourceViewProps | undefined,
  openAttachment: undefined as ContextType<typeof AttachmentPreviewContext>["openAttachment"],
  registerPreviewGuard: undefined as ResourceViewProps["registerNavigationGuard"],
  search: {
    close: vi.fn(),
    openSearch: vi.fn(),
    openResult: vi.fn(),
    setQuery: vi.fn(),
    setMessageFilter: vi.fn(),
  },
}));
vi.mock("./useDockLayout", async (original) => {
  const real = await original<typeof DockHookModule>();
  return {
    ...real,
    useDockLayout: (...args: Parameters<typeof real.useDockLayout>) => {
      const dock = real.useDockLayout(...args);
      observed.dock = dock;
      return dock;
    },
  };
});
vi.mock("./dockPersistence", async (original) => {
  const real = await original<typeof DockPersistenceModule>();
  return { ...real, updateDockConversationTitles: vi.fn(real.updateDockConversationTitles) };
});
vi.mock("@/hooks/useViewerId", () => ({
  useViewerId: () => "local",
  useIdentityReady: () => true,
}));
vi.mock("@/lib/host", async (original) => ({
  ...(await original<typeof HostModule>()),
  getTriuneServerIdentity: () => "title-server",
}));
vi.mock("@/hooks/useContextSearchController", () => ({
  useContextSearchController: () => observed.search,
}));
vi.mock("./WorkbenchBindings", () => ({
  WorkbenchBindings: ({ commands }: WorkbenchBindingsProps) => {
    observed.commands = commands;
    observed.workbench = useWorkbench();
    observed.references = useContext(ContextReferenceNavigationContext);
    observed.openAttachment = useContext(AttachmentPreviewContext).openAttachment;
    return null;
  },
}));
vi.mock("@/components/blocks/TerminalView", () => ({
  TerminalView: ({ terminalId, readOnly }: { terminalId: string; readOnly: boolean }) => (
    <input aria-label={terminalId} readOnly={readOnly} />
  ),
}));
vi.mock("@/shell/CommandPalette", () => ({ CommandPalette: () => null }));
vi.mock("./OpenLocationDialog", async (original) => ({
  ...(await original<typeof OpenLocationModule>()),
  OpenLocationDialog: ({ open }: { open: boolean }) => (open ? <p>Pick workspace</p> : null),
}));
vi.mock("@/components/onboarding/HostImportReview", () => ({ ImportReviewGate: () => null }));
vi.mock("@/components/OverlayScrollbars", () => ({ OverlayScrollbars: () => null }));
vi.mock("@/components/ui/sonner", () => ({ Toaster: () => null }));
// Keep the real conversation header, metadata hooks and scoped observation owner.
// Transcript rendering and unrelated file resources are outside this title test.
vi.mock("./ScopedConversationSurface", () => ({ ScopedConversationSurface: () => null }));
vi.mock("./ResourceView", () => ({
  ResourceView: (props: ResourceViewProps) => {
    const { kind, onBrowseChangedFile, registerNavigationGuard } = props;
    if (kind === "files") observed.finder = props;
    if (kind !== "preview") return null;
    if (props.active) observed.registerPreviewGuard = registerNavigationGuard;
    return (
      <button type="button" onClick={() => onBrowseChangedFile?.("src/next.ts")}>
        Browse next change
      </button>
    );
  },
  inheritResourceViewState: () => {},
}));
vi.mock("@/hooks/RunnerHealthProvider", () => ({
  useRunnerHealthRegistration: () => {},
  useSessionRunnerOnline: () => true,
  useSessionHostOnline: () => true,
}));
vi.mock("@/hooks/useBrowserAgentRelay", () => ({ useBrowserAgentRelay: () => {} }));
vi.mock("@/hooks/useUiOpenFile", () => ({ useUiOpenFile: () => {} }));
vi.mock("@/pages/CanvasPage", () => ({
  CanvasPage: ({
    canvasId,
    onCanvasChange,
    onOpenSession,
  }: {
    canvasId?: string;
    onCanvasChange: (id: string) => void;
    onOpenSession: (id: string) => void;
  }) => (
    <>
      <p>Board {canvasId ?? "Main"}</p>
      <button type="button" onClick={() => onCanvasChange("changed-board")}>
        Change board
      </button>
      <button type="button" onClick={() => onOpenSession("workspace-a")}>
        Open card A
      </button>
      <button type="button" onClick={() => onOpenSession("workspace-b")}>
        Open card B
      </button>
    </>
  ),
}));

const saved = {
  version: 1,
  shared: {
    version: 1,
    tree: "main",
    panes: [
      {
        id: "main",
        viewIds: ["conversation:workspace-a"],
        selectedViewId: "conversation:workspace-a",
      },
    ],
    views: [
      {
        id: "conversation:workspace-a",
        kind: "conversation",
        title: "Chat A",
        resource: {
          conversationId: "workspace-a",
        },
      },
    ],
    focusedPaneId: "main",
  },
  chats: [
    {
      conversationId: "workspace-a",
      layout: {
        version: 1,
        tree: {
          axis: "columns",
          ratio: 0.5,
          children: ["main", "pane-1"],
        },
        panes: [
          {
            id: "main",
            viewIds: ["conversation:workspace-a", "042cba04-10b5-413c-90fb-7b7468d3b675"],
            selectedViewId: "042cba04-10b5-413c-90fb-7b7468d3b675",
          },
          {
            id: "pane-1",
            viewIds: ["993eec43-474a-43b7-8fa6-e274df6e68e1"],
            selectedViewId: "993eec43-474a-43b7-8fa6-e274df6e68e1",
          },
        ],
        views: [
          {
            id: "conversation:workspace-a",
            kind: "conversation",
            title: "Chat A",
            resource: {
              conversationId: "workspace-a",
            },
          },
          {
            id: "993eec43-474a-43b7-8fa6-e274df6e68e1",
            kind: "files",
            title: "Finder",
            resource: {
              kind: "files",
              workspace: {
                id: "workspace-files",
                root: "/workspace",
                host_id: "browser-chat-host",
                target_kind: "host",
                available: true,
                permission_level: 4,
                capabilities: ["files", "git", "terminals"],
              },
              conversationId: "workspace-a",
            },
          },
          {
            id: "042cba04-10b5-413c-90fb-7b7468d3b675",
            kind: "preview",
            title: "notes.py",
            resource: {
              kind: "preview",
              workspace: {
                id: "workspace-files",
                root: "/workspace",
                host_id: "browser-chat-host",
                target_kind: "host",
                available: true,
                permission_level: 4,
                capabilities: ["files", "git", "terminals"],
              },
              conversationId: "workspace-a",
              path: "notes.py",
              fileOptions: {
                workspaceId: "workspace-files",
                workspace: {
                  id: "workspace-files",
                  root: "/workspace",
                  host_id: "browser-chat-host",
                  target_kind: "host",
                  available: true,
                  permission_level: 4,
                  capabilities: ["files", "git", "terminals"],
                },
                sourceViewId: "993eec43-474a-43b7-8fa6-e274df6e68e1",
                comparisonScope: "files",
                comparison: {
                  source: "git",
                  base: "HEAD",
                  target: "WORKTREE",
                },
              },
              sourceViewId: "993eec43-474a-43b7-8fa6-e274df6e68e1",
            },
          },
        ],
        focusedPaneId: "main",
      },
    },
  ],
  pins: {
    version: 1,
    tree: null,
    panes: [],
    views: [],
    focusedPaneId: null,
  },
  pinEdge: "right",
  pinRatio: 0.25,
  activeConversationId: "workspace-a",
  focusedViewId: "042cba04-10b5-413c-90fb-7b7468d3b675",
  automaticChatLayouts: true,
};
const rows = Array.from({ length: 50 }, (_, index) => ({
  id: index === 0 ? "workspace-a" : index === 1 ? "workspace-b" : `cold-${index}`,
  title: index === 0 ? "Chat A" : index === 1 ? "Chat B" : `Cold ${index}`,
  object: "conversation",
  owner: "local",
  labels: {},
  created_at: 1,
  updated_at: 1,
  permission_level: 4,
  pending_elicitations_count: 0,
}));
const page = {
  object: "list",
  data: rows,
  first_id: rows[0]!.id,
  last_id: rows.at(-1)!.id,
  has_more: false,
};
const mineKey = ["conversations", "", false, null, "mine"];
const fetchMock = vi.fn();
let client: QueryClient;
let sessionPage: typeof page;

function seedSessionPage(nextPage: typeof page) {
  sessionPage = nextPage;
  client.setQueryData(mineKey, { pages: [nextPage], pageParams: [undefined] });
}

const json = (data: unknown) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
beforeEach(() => {
  vi.stubGlobal("innerWidth", 1440);
  const matchMedia = window.matchMedia;
  vi.stubGlobal("matchMedia", (query: string) => ({
    ...matchMedia(query),
    matches: query === "(min-width: 768px)",
  }));
  localStorage.clear();
  conversationRegistry.clear();
  vi.mocked(updateDockConversationTitles).mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  initChatStore(client);
  seedSessionPage(page);
  client.setQueryData(["pinned-conversations"], { conversations: [], filterHonored: true });
  localStorage.setItem(
    dockStorageKey({ accountId: "local", serverId: "title-server", clientId: "browser" }),
    JSON.stringify(saved),
  );
  fetchMock.mockReset().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test.local");
    const path = url.pathname;
    if (/\/sessions\/[^/]+\/stream$/.test(path))
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      );
    if (/\/sessions\/[^/]+\/items$/.test(path))
      return Promise.resolve(json({ object: "list", data: [], has_more: false }));
    if (path === "/v1/sessions/projects") return Promise.resolve(json([]));
    if (path === "/v1/workbench-workspaces/workspace-files")
      return Promise.resolve(json(saved.chats[0]!.layout.views[2]!.resource.workspace));
    const session = /^\/v1\/sessions\/([^/]+)$/.exec(path);
    if (session)
      return Promise.resolve(
        json({
          ...rows.find((row) => row.id === session[1]),
          id: session[1],
          agent_id: "agent",
          status: "idle",
          pending_inputs: [],
          pending_elicitations: [],
          host_id: null,
        }),
      );
    if (path === "/v1/sessions") return Promise.resolve(json(sessionPage));
    if (path === "/v1/me") return Promise.resolve(json({ id: "local" }));
    if (path.includes("pinned"))
      return Promise.resolve(json({ conversations: [], data: [], filter_honored: true }));
    return Promise.resolve(
      json({ data: [], agents: [], hosts: [], projects: [], comments: [], terminals: [] }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  // jsdom has no negotiated server socket; keep the real SSE observation path.
  vi.stubGlobal("WebSocket", undefined);
});
afterEach(() => {
  cleanup();
  conversationRegistry.clear();
  client.clear();
  vi.unstubAllGlobals();
});

function LandingProbe() {
  const dock = useContext(LandingDockContext)!;
  return (
    <>
      <input aria-label="Draft message" />
      <button
        type="button"
        onClick={() => {
          dock.workspace.current = { hostId: "chosen", root: "/project" };
        }}
      >
        Choose project
      </button>
      <button type="button" onClick={() => dock.pane?.onCreated("workspace-b")}>
        Admit draft
      </button>
    </>
  );
}

function mountWorkbench(path = "/c/workspace-a", canvasEnabled = false) {
  const router = createMemoryRouter(
    [
      {
        element: <WorkbenchShell />,
        children: [
          { path: "/", element: <LandingProbe /> },
          { path: "/c/:conversationId", element: null },
          { path: "/canvas", element: null },
          { path: "/canvas/c/:conversationId", element: null },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <SidebarDataProvider
          config={{
            ...sidebarConfig,
            sharedAvailable: false,
            pinsIncludeShared: false,
            inboxIncludesShared: false,
            mineRefreshMs: 1_000_000,
          }}
        >
          <CapabilitiesProvider
            info={{ ...FALLBACK_SERVER_INFO, features: canvasEnabled ? { canvas: true } : {} }}
          >
            <RouterProvider router={router} />
          </CapabilitiesProvider>
        </SidebarDataProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return router;
}

it("opens phone navigation once for a badge tap and preserves the rest of the route", async () => {
  vi.stubGlobal("innerWidth", 390);
  const matchMedia = window.matchMedia;
  vi.stubGlobal("matchMedia", (query: string) => ({
    ...matchMedia(query),
    matches: query === "(max-width: 767.98px)",
  }));
  const router = mountWorkbench();
  const drawer = document.querySelector('aside[aria-label="Conversations"]');
  expect(drawer).toHaveAttribute("data-collapsed", "true");
  const user = userEvent.setup();
  const navigation = screen.getByRole("button", { name: "Open navigation", expanded: false });
  await user.click(navigation);
  expect(navigation).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("complementary", { name: "Conversations" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Close sidebar" }));
  expect(drawer).toHaveAttribute("data-collapsed", "true");
  expect(navigation).toHaveAttribute("aria-expanded", "false");
  await act(() => router.navigate("/?sidebar=open&source=badge#sessions", { state: { id: 7 } }));
  await waitFor(() => expect(router.state.location.search).toBe("?source=badge"));
  expect(router.state.historyAction).toBe("REPLACE");
  expect(router.state.location).toMatchObject({
    pathname: "/",
    hash: "#sessions",
    state: { id: 7 },
  });
  expect(screen.getByRole("complementary", { name: "Conversations" })).toBeVisible();
  expect(screen.getByLabelText("Draft message")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Close sidebar" }));
  expect(drawer).toHaveAttribute("data-collapsed", "true");
  expect(router.state.location.search).toBe("?source=badge");
});

it("keeps a routed draft mounted, resets on explicit New Session and adopts only its own workspace", async () => {
  const router = mountWorkbench("/c/workspace-a", true);
  const original = observed.dock!.layout;
  await act(() => router.navigate("/"));
  const input = screen.getByLabelText("Draft message");
  fireEvent.change(input, { target: { value: "still here" } });
  expect(screen.queryAllByRole("tab")).toHaveLength(0);
  expect(observed.workbench!.focusedConversationId).toBeUndefined();
  act(() => observed.commands!.find((item) => item.id === "open-files")!.run());
  await screen.findByText("Pick workspace");
  act(() => observed.workbench!.openView({ kind: "canvas" }));
  expect(input).toHaveValue("still here");
  expect(router.state.location.search).toBe("");
  expect(observed.dock!.layout.views.map((view) => view.kind)).toEqual(["conversation", "canvas"]);
  await act(() => router.navigate("/"));
  expect(screen.queryAllByRole("tab")).toHaveLength(0);
  expect(screen.queryByText("Pick workspace")).toBeNull();
  fireEvent.click(screen.getByText("Choose project"));
  const fallback = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url, init) =>
    String(url).endsWith("/workbench-workspaces")
      ? Promise.resolve(json({ id: "chosen-files", host_id: "chosen", root: "/project" }))
      : fallback(url, init),
  );
  act(() => observed.commands!.find((item) => item.id === "open-files")!.run());
  await screen.findByRole("tab", { name: "Finder" });
  expect(
    fetchMock.mock.calls
      .filter(
        ([url, init]) => init?.method === "POST" && String(url).includes("workbench-workspaces"),
      )
      .map(([, init]) => JSON.parse(init.body)),
  ).toEqual([{ host_id: "chosen", root: "/project" }]);
  expect(
    fetchMock.mock.calls.some(
      ([url, init]) => init?.method === "POST" && String(url).endsWith("/sessions"),
    ),
  ).toBe(false);
  act(() => observed.dock!.applyPreset("columns"));
  fireEvent.click(screen.getByText("Admit draft"));
  await waitFor(() => expect(router.state.location.pathname).toBe("/c/workspace-b"));
  expect(observed.dock!.activeConversationId).toBe("workspace-b");
  expect(observed.dock!.layout.panes).toHaveLength(2);
  await act(() => router.navigate("/"));
  expect(screen.queryAllByRole("tab")).toHaveLength(0);
  await act(() => router.navigate("/c/workspace-a"));
  expect(observed.dock!.layout).toEqual(original);
});

it.each([600, 900])("admits a Canvas deep link once in a %spx dock", async (width) => {
  localStorage.clear();
  seedSessionPage({ ...page, data: rows.slice(0, 2), last_id: "workspace-b" });
  const getRect = HTMLElement.prototype.getBoundingClientRect;
  const measure = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("dock-workspace") ||
        this.firstElementChild?.classList.contains("dock-workspace")
        ? new DOMRect(0, 0, width, 600)
        : getRect.call(this);
    });
  try {
    const router = mountWorkbench("/canvas/c/workspace-a?canvas=project-alpha", true);
    await screen.findByRole("tab", { name: "Canvas" });
    expect(router.state.historyAction).toBe("REPLACE");
    expect(router.state.location.pathname + router.state.location.search).toBe("/?view=workbench");
    expect(observed.dock!.layout.panes).toHaveLength(width === 600 ? 1 : 2);

    fireEvent.click(screen.getByRole("tab", { name: "Canvas" }));
    expect(await screen.findByText("Board project-alpha")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Change board" }));
    expect(await screen.findByText("Board changed-board")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open card B" }));
    expect(observed.dock!.layout.panes).toHaveLength(width === 600 ? 1 : 2);
    const order = observed.dock!.layout.panes.map((pane) => pane.viewIds);
    fireEvent.click(screen.getByRole("tab", { name: "Canvas" }));
    fireEvent.click(screen.getByRole("button", { name: "Open card A" }));
    expect(observed.dock!.layout.panes.map((pane) => pane.viewIds)).toEqual(order);
    expect(screen.getByRole("tab", { name: "Chat A" })).toHaveAttribute("aria-selected", "true");

    act(() => observed.workbench!.openView({ kind: "canvas" }));
    expect(screen.getAllByRole("tab", { name: "Canvas" })).toHaveLength(1);
    const canvas = observed.dock!.layout.views.find((view) => view.kind === "canvas");
    cleanup();
    mountWorkbench("/?view=workbench", true);
    expect(await screen.findByText("Board changed-board")).toBeVisible();
    expect(observed.dock!.layout.views.find((view) => view.kind === "canvas")).toEqual(canvas);
    fireEvent.click(screen.getByRole("button", { name: "Close Canvas" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Canvas" })).toBeNull());
    cleanup();
    mountWorkbench("/?view=workbench", true);
    expect(await screen.findByRole("tab", { name: "Chat A" })).toBeVisible();
    expect(screen.queryByRole("tab", { name: "Canvas" })).toBeNull();
  } finally {
    measure.mockRestore();
  }
});

it("splits a new workspace shell beside Agent CLI without replacing either terminal", async () => {
  const user = userEvent.setup();
  const fallback = fetchMock.getMockImplementation()!;
  const shell = {
    id: "shell-a",
    metadata: { terminal_name: "bash", session_key: "manual", running: true },
    state: "running",
    connectivity: "connected",
  };
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://test.local").pathname;
    if (path === "/v1/sessions/workspace-a/resources/terminals")
      return Promise.resolve(json({ data: [{ id: "terminal_codex_main" }] }));
    if (path === "/v1/workbench-workspaces/resolve")
      return Promise.resolve(json(saved.chats[0]!.layout.views[2]!.resource.workspace));
    if (path === "/v1/workbench-workspaces/workspace-files/terminals" && init?.method === "POST")
      return Promise.resolve(json(shell));
    if (path === "/v1/workbench-workspaces/workspace-files/terminals/shell-a")
      return Promise.resolve(json(shell));
    return fallback(input, init);
  });
  mountWorkbench();
  await user.click(await screen.findByRole("tab", { name: "Chat A" }));
  act(() => observed.commands!.find((command) => command.id === "open-agent-terminal")!.run());
  const agent = await screen.findByLabelText("terminal_codex_main");
  const pane = screen.getByRole("tab", { name: "Agent CLI" }).closest("section")!;
  await user.click(within(pane).getByRole("button", { name: "Add view to pane" }));
  await user.click(screen.getByRole("menuitem", { name: "Terminal" }));
  const manual = await screen.findByLabelText("shell-a");
  expect(manual).not.toHaveAttribute("readonly");
  expect(agent).not.toBeVisible();
  const paneCount = screen.getAllByRole("tablist").length;
  fireEvent.contextMenu(within(pane).getByRole("tab", { name: /bash/ }));
  await user.click(screen.getByRole("menuitem", { name: "Split right" }));
  expect(agent).toBeVisible();
  expect(manual).toBeVisible();
  expect(screen.getAllByRole("tablist")).toHaveLength(paneCount + 1);
  expect(within(pane).getByRole("tab", { selected: true })).toHaveAccessibleName("Agent CLI");
});

it("focuses a reordered chat in place from tab, agent and message links, while drops still move it", async () => {
  // Keep the real sidebar, but avoid rendering 48 unrelated rows on each focus change.
  seedSessionPage({ ...page, data: rows.slice(0, 2), last_id: "workspace-b" });
  const router = mountWorkbench();
  const source = await screen.findByRole("tab", { name: "Chat A" });
  const sourceViewId = "conversation:workspace-a";
  const target = "conversation:workspace-b";
  act(() => observed.workbench!.openConversation("workspace-b", { mode: "tab", sourceViewId }));
  const chat = screen.getByRole("tab", { name: "Chat B" });
  fireEvent.keyDown(chat, { key: "ArrowLeft", altKey: true });
  const { tree, panes, focusedPaneId } = observed.dock!.layout;
  expect(panes[0]).toEqual({
    id: "main",
    viewIds: [sourceViewId, target, saved.focusedViewId],
    selectedViewId: target,
  });
  const finder = screen.getByRole("tab", { name: "Finder" });
  const expectFocused = () => {
    const dock = observed.dock!;
    const expected = { tree, panes, focusedPaneId };
    expect(dock.layout).toMatchObject(expected);
    expect(dock.activeConversationId).toBe("workspace-a");
    const restored = parseDockPersistence(localStorage.getItem(dock.scopeKey)!)!;
    expect(composeDockLayout(restored)).toMatchObject(expected);
    expect(chat).toHaveAttribute("aria-selected", "true");
    expect(observed.workbench!.focusedConversationId).toBe("workspace-b");
  };
  fireEvent.click(source);
  act(() => observed.workbench!.openConversation("workspace-b", { mode: "tab", sourceViewId }));
  expectFocused();
  act(() => observed.dock!.pinView(target));
  fireEvent.click(source);
  act(() =>
    observed.workbench!.openView(
      { kind: "conversation", conversationId: "workspace-b", sourceViewId },
      { beside: true },
    ),
  );
  expectFocused();
  fireEvent.click(source);
  localStorage.setItem("triune:file-opening", "split");
  await act(async () => {
    observed.references!.openConversation("workspace-b", { sourceViewId, messageId: "quote/42" });
  });
  expectFocused();
  expect(observed.dock!.pinnedViewIds).toEqual([target]);
  expect(router.state.location.pathname).toBe("/c/workspace-b");
  expect(router.state.location.search).toBe("?message=quote%2F42");
  fireEvent.click(finder);
  expect(observed.workbench!.focusedConversationId).toBe("workspace-b");

  fireEvent.drop(finder, {
    dataTransfer: {
      types: [CONVERSATION_DRAG_MIME],
      getData: () => JSON.stringify({ id: "workspace-b", title: "Chat B" }),
    },
  });
  expect(observed.dock!.layout.panes.map((pane) => pane.viewIds)).toEqual([
    [sourceViewId, saved.focusedViewId],
    [target, ...panes[1].viewIds],
  ]);
});

it("keeps a temporary middle tab in place when Finder revisits it and a chat citation keeps it open", async () => {
  mountWorkbench();
  const finder = await screen.findByRole("tab", { name: "Finder" });
  const browse = () => {
    fireEvent.click(finder);
    const { onOpenFile, viewId, workspace } = observed.finder!;
    act(() =>
      onOpenFile("other.py", {
        sourceViewId: viewId,
        workspace,
        previewTab: true,
        comparisonScope: "files",
      }),
    );
  };
  browse();
  const editor = observed.dock!.layout.views.find((view) => view.temporary)!;
  act(() => observed.workbench!.openConversation("workspace-b", { mode: "tab" }));
  const { tree, panes } = observed.dock!.layout;
  localStorage.setItem("triune:file-opening", "split");
  browse();
  const expected = {
    tree,
    panes: [{ ...panes[0], selectedViewId: editor.id }, panes[1]],
    focusedPaneId: "main",
  };
  expect(observed.dock!.layout).toMatchObject(expected);
  expect(observed.dock!.layout.views.find((view) => view.temporary)).toBe(editor);
  const cancel = vi.fn((_destination, _options, _navigate, reject) => reject());
  const unregister = observed.registerPreviewGuard!(cancel);
  fireEvent.click(screen.getByRole("tab", { name: "Chat A" }));
  const fallback = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://test.local").pathname;
    if (path === "/v1/sessions/workspace-a/attachments/references/citation/metadata") {
      return Promise.resolve(
        json({ kind: "file", path: "other.py", workspace: editor.resource.workspace }),
      );
    }
    return fallback(input, init);
  });
  await act(async () => {
    await observed.openAttachment!(
      {
        sessionId: "workspace-a",
        itemId: "citation",
        reference: "other.py",
        fileOptions: { line: 42 },
      },
      { placement: "beside" },
    );
  });
  expect(cancel).not.toHaveBeenCalled();
  expect(observed.dock!.layout).toMatchObject(expected);
  const kept = observed.dock!.layout.views.find((view) => view.id === editor.id)!;
  expect(kept.temporary).toBeUndefined();
  const { resource } = kept;
  expect(resource).toMatchObject({
    ...editor.resource,
    fileOptions: { ...(editor.resource.fileOptions as object), line: 42 },
  });
  expect(resource).not.toHaveProperty("originalAttachment");
  unregister();
});

it("keeps each answer in its own Finder without resolving a live workspace", async () => {
  mountWorkbench();
  await screen.findByRole("tab", { name: "Chat A" });
  fireEvent.click(screen.getByRole("tab", { name: "Chat A" }));
  const openAndCheck = async (capturedTurnId: string) => {
    act(() =>
      observed.workbench!.openView({
        kind: "files",
        conversationId: "workspace-a",
        sourceViewId: "conversation:workspace-a",
        capturedTurnId,
      }),
    );
    await waitFor(() => {
      const layout = observed.dock!.layout;
      const pane = layout.panes.find((candidate) => candidate.id === layout.focusedPaneId)!;
      const selected = layout.views.find((candidate) => candidate.id === pane.selectedViewId)!;
      expect(selected.resource).toMatchObject({
        conversationId: "workspace-a",
        capturedTurnId,
        changesOnly: true,
      });
      expect(selected.resource.workspace).toBeUndefined();
    });
  };
  await openAndCheck("older");
  await openAndCheck("newer");
  await openAndCheck("older");
  expect(observed.dock!.layout.views.filter((view) => view.resource.capturedTurnId)).toHaveLength(
    2,
  );
  expect(
    fetchMock.mock.calls.some(([url]) => String(url).endsWith("/workbench-workspaces/resolve")),
  ).toBe(false);
});

it("opens a chat workspace reference without waiting for a capture request", async () => {
  mountWorkbench();
  await screen.findByRole("tab", { name: "Chat A" });
  fireEvent.click(screen.getByRole("tab", { name: "Chat A" }));
  const workspace = saved.chats[0]!.layout.views[2]!.resource.workspace;
  const key = ["chat-file-location", "workspace-a", "citation", "guide.md"];
  client.setQueryData(key, { kind: "missing", path: "guide.md", workspace });
  const requests: string[] = [];
  const fallback = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://test.local").pathname;
    if (path.startsWith("/v1/sessions/workspace-a/attachments/references/citation/")) {
      requests.push(path.split("/").at(-1)!);
      return Promise.resolve(json({ kind: "file", path: "guide.md", workspace }));
    }
    return fallback(input, init);
  });
  await act(async () => {
    await observed.openAttachment!({
      sessionId: "workspace-a",
      itemId: "citation",
      reference: "guide.md",
    });
  });
  expect(screen.getByRole("tab", { name: "guide.md" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("button", { name: "Browse next change" })).toBeVisible();
  expect(requests).toEqual(["metadata"]);
});

it("reopens the same URL on a new navigation entry and refreshes its line jump", async () => {
  const router = mountWorkbench();
  await screen.findByRole("button", { name: "Browse next change" });
  localStorage.setItem("triune:file-opening", "split");
  const editor = observed.dock!.layout.views.find((view) => view.kind === "preview")!;
  const href = "/c/workspace-a?file=notes.py&workspace=workspace-files&line=42";
  await act(() => router.navigate(href));
  const first = observed.dock!.layout.views.find((view) => view.id === editor.id)!;
  expect(first.resource.fileOptions).toMatchObject({ line: 42 });
  fireEvent.click(screen.getByRole("tab", { name: "Chat A" }));
  expect(screen.getByRole("tab", { name: editor.title })).toHaveAttribute("aria-selected", "false");
  await act(() => router.navigate(href));
  await waitFor(() =>
    expect(screen.getByRole("tab", { name: editor.title })).toHaveAttribute(
      "aria-selected",
      "true",
    ),
  );
  const reopened = observed.dock!.layout.views.filter((view) => view.kind === "preview");
  expect(reopened).toHaveLength(1);
  expect(reopened[0]!.id).toBe(editor.id);
  expect(reopened[0]!.resource.linkRequestId).not.toBe(first.resource.linkRequestId);
});

// TRIUNE-FULL-AUDIT-a29b543ead51e8
it.skip("retargets only the invoking editor and clears citation state under Always split", async () => {
  localStorage.setItem("triune:file-opening", "split");
  mountWorkbench();
  await screen.findByRole("button", { name: "Browse next change" });
  const before = observed.dock!.layout;
  const editor = before.views.find((view) => view.kind === "preview")!;
  await act(async () => {
    await observed.dock!.updateView(editor.id, {
      resource: {
        ...editor.resource,
        commentId: "old",
        linkRequestId: "citation",
        fileOptions: {
          ...(editor.resource.fileOptions as Record<string, unknown>),
          line: 42,
          pdfDestination: { page: 3 },
        },
      },
    });
  });
  fireEvent.click(screen.getByRole("button", { name: "Browse next change" }));
  await screen.findByRole("tab", { name: "next.ts" });
  const next = observed.dock!.layout;
  expect(next.panes).toEqual(before.panes);
  const updated = next.views.find((view) => view.id === editor.id)!;
  expect(updated.resource).toMatchObject({
    path: "src/next.ts",
    workspace: editor.resource.workspace,
    fileOptions: { comparisonScope: "files", comparison: { source: "git" } },
  });
  expect(updated.resource).not.toHaveProperty("commentId");
  expect(updated.resource).not.toHaveProperty("linkRequestId");
  expect(updated.resource.fileOptions).not.toHaveProperty("line");
  expect(updated.resource.fileOptions).not.toHaveProperty("pdfDestination");
});

it("keeps the breadcrumb and tab in sync across automatic naming and session switches", async () => {
  mountWorkbench();
  const sidebar = await screen.findByRole("complementary");
  const select = (name: string) => fireEvent.click(within(sidebar).getByText(name));
  const expectTitle = async (name: string) => {
    expect(await screen.findByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
    await waitFor(() =>
      expect(screen.getByRole("navigation", { name: "Conversation ancestry" })).toHaveTextContent(
        name,
      ),
    );
  };
  select("Chat B");
  await expectTitle("Chat B");

  // The list receives the generated name while the session snapshot still says Chat B.
  const generated = "Review workspace changes";
  act(() => {
    const data = rows.map((row) => (row.id === "workspace-b" ? { ...row, title: generated } : row));
    client.setQueryData(mineKey, { pages: [{ ...page, data }], pageParams: [undefined] });
  });
  await expectTitle(generated);
  select("Chat A");
  await expectTitle("Chat A");
  select(generated);
  await expectTitle(generated);
}, 15000);

// TRIUNE-FULL-AUDIT-309861db714b8c
it.skip("projects cached Chat B after the real sidebar changes a split file layout to its real conversation", async () => {
  const router = mountWorkbench();
  await screen.findByRole("tab", { name: "notes.py" });
  await waitFor(() =>
    expect(vi.mocked(updateDockConversationTitles).mock.calls.at(-1)?.[1].get("workspace-b")).toBe(
      "Chat B",
    ),
  );
  expect(observed.dock!.retainedViews.some((view) => view.id === "conversation:workspace-b")).toBe(
    false,
  );
  setSessionDraft("workspace-a", { text: "Keep my unsent draft", files: [] });
  const owner = observed.dock!.layout;
  const writes = vi.spyOn(Storage.prototype, "setItem");
  const sidebar = screen.getByRole("complementary");
  fireEvent.click(within(sidebar).getByText("Chat B", { exact: true }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/c/workspace-b"));
  expect(
    await screen.findByRole("tabpanel", { name: "Chat B" }, { timeout: 5000 }),
  ).toHaveAttribute("data-dock-view", "conversation:workspace-b");
  expect(screen.getByRole("tab", { name: "Chat B" })).toHaveAttribute("aria-selected", "true");
  const descriptor = observed.dock!.retainedViews.find(
    (view) => view.id === "conversation:workspace-b",
  );
  expect(descriptor).toMatchObject({
    kind: "conversation",
    title: "Chat B",
    resource: { conversationId: "workspace-b" },
  });
  const persisted = JSON.parse(localStorage.getItem(observed.dock!.scopeKey)!);
  expect(
    persisted.chats.find(
      (chat: { conversationId: string }) => chat.conversationId === "workspace-b",
    ).layout.views[0].title,
  ).toBe("Chat B");
  const titled = observed.dock!.layout;
  const titleWrites = writes.mock.calls.filter(([key]) => key === observed.dock!.scopeKey).length;
  // Equal title data and selecting the focused view must not persist another batch.
  act(() => {
    client.setQueryData(mineKey, client.getQueryData(mineKey));
    observed.dock!.focusView("conversation:workspace-b");
  });
  expect(observed.dock!.layout).toBe(titled);
  expect(writes.mock.calls.filter(([key]) => key === observed.dock!.scopeKey)).toHaveLength(
    titleWrites,
  );
  await act(async () => router.navigate(-1));
  await waitFor(() => expect(observed.dock!.activeConversationId).toBe("workspace-a"));
  expect(observed.dock!.layout.focusedPaneId).toBe(owner.focusedPaneId);
  expect(observed.dock!.layout.panes.map((pane) => pane.selectedViewId)).toEqual(
    owner.panes.map((pane) => pane.selectedViewId),
  );
  await act(async () => router.navigate(1));
  await waitFor(() => expect(observed.dock!.activeConversationId).toBe("workspace-b"));
  fireEvent.click(within(sidebar).getByText("Chat A", { exact: true }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/c/workspace-a"));
  await screen.findByRole("tab", { name: "Chat A" });
  expect(observed.dock!.layout.panes.map((pane) => pane.viewIds)).toEqual(
    owner.panes.map((pane) => pane.viewIds),
  );
  expect(observed.dock!.layout.views.find((view) => view.kind === "preview")).toBe(
    owner.views.find((view) => view.kind === "preview"),
  );
  expect(observed.dock!.layout.views.find((view) => view.kind === "files")).toBe(
    owner.views.find((view) => view.kind === "files"),
  );
  const preview = owner.views.find((view) => view.kind === "preview")!;
  act(() => observed.dock!.focusView(preview.id));
  fireEvent.click(within(sidebar).getByText("Chat A", { exact: true }));
  expect(screen.getByRole("tab", { name: "Chat A" })).toHaveAttribute("aria-selected", "true");
  expect(router.state.location.pathname).toBe("/c/workspace-a");
  expect(getSessionDraft("workspace-a")?.text).toBe("Keep my unsent draft");
  writes.mockRestore();
}, 15000);
