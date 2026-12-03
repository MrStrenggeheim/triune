// Modified for Triune.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarDataProvider } from "@/hooks/useSidebarData";
import { WorkbenchProvider, type OpenConversationOptions } from "@/workbench/WorkbenchContext";
import { conversation, conversationPage } from "@/test/sidebarMockHelpers";
import type * as IdentityModule from "@/lib/identity";
import type * as ConversationHooks from "@/hooks/useConversations";
import type * as SessionDraftHooks from "@/lib/sessionDrafts";
import {
  branchParent,
  SUBCHAT_PARENT_LABEL,
  SUBCHAT_POLICY_LABEL,
  type BranchConversation,
} from "@/lib/conversationBranches";
import { authenticatedFetch } from "@/lib/identity";
import { writeShowSubchatCounts } from "@/lib/subchatCountPreference";
import { useConversations } from "@/hooks/useConversations";
import { Sidebar } from "./Sidebar";
import { SIDEBAR_CONVERSATION_DRAG_MIME } from "./sidebarConversationDrag";
import { clearSessionDrafts, setSessionDraft } from "@/lib/sessionDrafts";
import { markConversationUnread, resetReadStateForTests } from "@/hooks/useUnseenConversations";
import { readEffectiveBindings, writeKeybindingOverrides } from "@/lib/keybindingPreferences";
import { resourceViewStorageScope, writeResourceViewState } from "@/lib/resourceViewStorage";

const actions = vi.hoisted(() => ({
  open: vi.fn(),
  move: vi.fn(),
  place: vi.fn(async () => {}),
  renderedRow: vi.fn(),
  reorder: vi.fn(),
  pin: vi.fn(() => Promise.resolve({})),
  projects: [] as { id: string; name: string; archived?: boolean }[],
  pinned: [] as ReturnType<typeof conversation>[],
}));

vi.mock("@/hooks/useScopeCache", () => import("@/test/mockScopeCache"));
vi.mock("@/lib/sessionDrafts", async (original) => {
  const actual = await original<typeof SessionDraftHooks>();
  const useHasSessionDraft: typeof actual.useHasSessionDraft = (id) => {
    actions.renderedRow(id);
    return actual.useHasSessionDraft(id);
  };
  return { ...actual, useHasSessionDraft };
});
vi.mock("@/hooks/useConversations", async (original) => {
  const { conversationHooksMock } = await import("@/test/sidebarMockHelpers");
  return {
    ...conversationHooksMock(),
    applySessionTombstones: (await original<typeof ConversationHooks>()).applySessionTombstones,
    useProjects: () => ({ data: actions.projects }),
    useMoveToProject: () => ({ mutate: actions.move }),
    useMoveSubchat: () => ({ mutateAsync: actions.place }),
    useReorderPinnedConversations: () => ({ mutate: actions.reorder }),
    useTogglePinnedConversation: () => ({ mutateAsync: actions.pin }),
    usePinnedConversations: () => ({
      data: { conversations: actions.pinned, filterHonored: true },
      isSuccess: true,
    }),
  };
});
vi.mock("@/components/PermissionsModal", () => ({ PermissionsModal: () => null }));
vi.mock("@/lib/identity", async (original) => ({
  ...(await original<typeof IdentityModule>()),
  authenticatedFetch: vi.fn(),
}));
const branch = (id: string, parent?: string): BranchConversation => ({
  ...conversation(id),
  labels: parent ? { [SUBCHAT_POLICY_LABEL]: id } : {},
  branch: parent
    ? { source_conversation_id: parent, reference_only: true, recovery: "replay" }
    : null,
});
const rows = [
  branch("root"),
  branch("one", "root"),
  branch("two", "one"),
  branch("three", "two"),
  branch("four", "three"),
];
function mockBranchRoutes(branchRows: BranchConversation[]) {
  vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
    const parsed = new URL(String(url), "http://test");
    const route = parsed.pathname.match(
      /^\/v1\/sessions\/([^/]+)\/(branch-children|branch-lineage)$/,
    );
    if (!route) return new Response(null, { status: 404 });
    const [, id, kind] = route;
    if (kind === "branch-children")
      return Response.json({
        data: branchRows.filter((row) => branchParent(row) === id),
        has_more: false,
      });
    const lineage: BranchConversation[] = [];
    let row = branchRows.find((item) => item.id === id);
    while (row) {
      lineage.unshift(row);
      const parent = branchParent(row);
      row = branchRows.find((item) => item.id === parent);
    }
    return Response.json({ data: lineage, has_more: false });
  });
}
for (const row of rows.slice(0, -1)) row.has_sidebar_children = true;

beforeEach(() => {
  localStorage.clear();
  writeResourceViewState(
    `state:${JSON.stringify([resourceViewStorageScope(), "conversation-tree", "sidebar", "expanded"])}`,
    undefined,
  );
  clearSessionDrafts();
  resetReadStateForTests();
  actions.projects = [];
  actions.pinned = [];
  vi.mocked(useConversations).mockReturnValue(conversationPage([rows[0]]));
  mockBranchRoutes(rows);
});
afterEach(() => {
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  cleanup();
  vi.clearAllMocks();
});
function renderTree(initial = "root", owner?: string | null, onOpenSearch?: () => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let focusConversation: (id: string) => void;
  let navigateTo: (path: string) => void;
  function Harness() {
    const [focusedConversationId, setFocused] = useState(initial);
    focusConversation = setFocused;
    navigateTo = useNavigate();
    const [layoutOwnerConversationId, setOwner] = useState(owner);
    const navigation = {
      focusedConversationId,
      layoutOwnerConversationId,
      openConversationIds: ["root", "two"],
      openConversation: (id: string, options?: OpenConversationOptions) => {
        actions.open(id, options);
        if (!options?.beside) {
          setFocused(id);
          if (owner !== undefined && options?.mode !== "tab") setOwner(id);
        }
      },
      openView: vi.fn(),
    };
    return (
      <WorkbenchProvider value={navigation}>
        <Sidebar workbench open onClose={vi.fn()} onOpenSearch={onOpenSearch} />
      </WorkbenchProvider>
    );
  }
  return {
    ...render(
      <QueryClientProvider client={client}>
        <SidebarDataProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[`/sessions/${initial}`]}>
              <Harness />
            </MemoryRouter>
          </TooltipProvider>
        </SidebarDataProvider>
      </QueryClientProvider>,
    ),
    focusConversation: (id: string) => act(() => focusConversation(id)),
    navigateTo: (path: string) => act(() => navigateTo(path)),
  };
}
// TRIUNE-FULL-AUDIT-9ca728c95fa890
it.skip("coordinates a conversation hold with its drag sensor and never navigates on release", async () => {
  renderTree();
  const row = await screen.findByRole("link", { name: "root" });
  vi.useFakeTimers();
  try {
    const touch = { identifier: 1, target: row, clientX: 20, clientY: 20 };
    fireEvent.pointerDown(row, { pointerType: "touch", pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.touchStart(row, { touches: [touch], changedTouches: [touch] });
    act(() => vi.advanceTimersByTime(499));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.querySelector("[data-sidebar-drag-overlay]")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("menuitem", { name: "Open to side" })).toBeInTheDocument();
    fireEvent.pointerUp(row, { pointerType: "touch", pointerId: 1 });
    fireEvent.touchEnd(row, { touches: [], changedTouches: [touch] });
    fireEvent.click(row);
    expect(actions.open).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  } finally {
    cleanup();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  }
});

// TRIUNE-FULL-AUDIT-b0683557ef3359
it.skip("preserves the running spinner on a chat open elsewhere", async () => {
  vi.mocked(useConversations).mockReturnValue(
    conversationPage([{ ...rows[0], status: "running" }]),
  );
  renderTree("two");
  const spinner = await screen.findByRole("img", { name: "Session running" });
  expect(spinner.querySelector("svg")).not.toBeNull();
  expect(spinner.closest("[data-sidebar-session-id]")).toHaveAttribute(
    "data-open-elsewhere",
    "true",
  );
  expect(screen.queryByLabelText("Open elsewhere")).toBeNull();
});

// TRIUNE-FULL-AUDIT-b90346c76c2b47
it.skip("uses trailing parent-only disclosure without reserving a leading root gutter", async () => {
  renderTree();
  const expand = await screen.findByRole("button", { name: "Expand subchats of root" });
  const root = screen.getByRole("link", { name: "root" }).closest("li")!;
  expect(expand).toHaveTextContent("");
  expect(expand).toHaveAttribute("data-menu-feedback", "off");
  expect(expand).toHaveClass("size-6");
  expect(
    expand.compareDocumentPosition(within(root).getByTestId("conversation-actions")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(root.style.getPropertyValue("--sidebar-row-inset")).toBe("0px");
  expect(screen.queryByText("Conversations")).toBeNull();
  expect(document.querySelector(".sidebar-header-row")).toBeNull();
  expect(screen.getByTestId("new-chat-button")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Projects" })).toBeInTheDocument();
  fireEvent.click(expand);
  const child = await screen.findByRole("link", { name: "one" });
  expect(child.closest("li")!.style.marginInlineStart).toBe("var(--sidebar-row-inset)");
  expect(child.closest("li")!.style.getPropertyValue("--sidebar-row-inset")).toBe(
    "calc(var(--list-row-padding-inline) + 8px + var(--list-row-gap) + 0 * var(--sidebar-tree-indent, 10px))",
  );
  expect(screen.queryByRole("link", { name: "two" })).toBeNull();
  expect(screen.getByRole("button", { name: "Expand subchats of one" })).toHaveTextContent("");
  const guide = child.closest("li")!.querySelector("[data-sidebar-tree-guide]")!;
  expect(guide).toHaveClass("w-px", "bg-muted-foreground/50", "pointer-events-none");
  expect(guide.className).not.toMatch(/opacity-0/);
  expect((guide as HTMLElement).style.insetInlineStart).toBe(
    "calc(var(--list-row-padding-inline) + 8px + 0 * var(--sidebar-tree-indent, 10px) - var(--sidebar-row-inset, 0px))",
  );
  for (const id of ["one", "two", "three"]) {
    // oxlint-disable-next-line no-await-in-loop
    fireEvent.click(await screen.findByRole("button", { name: `Expand subchats of ${id}` }));
  }
  const leaf = await screen.findByRole("link", { name: "four" });
  expect(leaf.closest("li")!.querySelectorAll("[data-sidebar-tree-guide]")).toHaveLength(4);
  expect(within(leaf.closest("li")!).queryByRole("button", { name: /subchats/ })).toBeNull();
});

it.each([
  { status: "idle" as const, pending: 0, marker: "New messages" },
  { status: "running" as const, pending: 0, marker: "Session running" },
  { status: "idle" as const, pending: 2, marker: "2 approval prompts waiting" },
])(
  "retains the draft and $marker markers alongside open row actions",
  async ({ status, pending, marker }) => {
    vi.mocked(useConversations).mockReturnValue(
      conversationPage([{ ...rows[0], status, pending_elicitations_count: pending }]),
    );
    setSessionDraft("root", { text: "unfinished", files: [] });
    markConversationUnread("root", rows[0].updated_at);
    renderTree("two");
    const row = (await screen.findByRole("link", { name: /root/ })).closest("li")!;
    const indicators = within(row).getByTestId("conversation-indicators");
    expect(row).toHaveClass("gap-[var(--list-gap)]", "min-w-0");
    expect(within(row).getByRole("link")).toHaveClass("min-w-0", "flex-1");
    expect(within(row).getByRole("img", { name: marker })).toBeInTheDocument();
    const trigger = within(row).getByRole("button", { name: "Conversation actions" });
    expect(trigger).toHaveAccessibleDescription(expect.stringContaining("Draft"));
    expect(trigger).toHaveAccessibleDescription(expect.stringContaining("New messages"));
    expect(trigger.parentElement).toContainElement(indicators);
    fireEvent.pointerDown(trigger, { button: 0 });
    expect(screen.getByRole("menuitem", { name: "Open to side" })).toBeInTheDocument();
    expect(row).toHaveAttribute("data-menu-open", "true");
    expect(trigger).toHaveAccessibleDescription(expect.stringContaining("Draft"));
    expect(indicators.closest("button")).toHaveClass("sidebar-session-status");
  },
);

it("rolls up independent raw descendant facts only while collapsed, regardless of intermediate disclosure", async () => {
  const child = {
    id: "one",
    status: "idle" as const,
    updated_at: 100,
    pending_elicitations_count: 2,
    viewer_last_seen: 99,
  };
  const grandchild = {
    ...child,
    id: "two",
    status: "running" as const,
    pending_elicitations_count: 0,
  };
  const parent = {
    ...rows[0],
    status: "running" as const,
    activity: {
      own_status: "failed" as const,
      descendant_running: true,
      descendants_complete: true,
      descendants: [child, grandchild],
    },
  };
  const branchRows = [
    parent,
    {
      ...rows[1],
      activity: {
        own_status: "idle" as const,
        descendant_running: true,
        descendants_complete: true,
        descendants: [grandchild],
      },
    },
    ...rows.slice(2),
  ];
  const legacyRows = branchRows.map((row) => ({ ...row, has_sidebar_children: undefined }));
  vi.mocked(useConversations).mockReturnValue(conversationPage(legacyRows));
  mockBranchRoutes(legacyRows);
  renderTree("root");
  const row = (await screen.findByRole("link", { name: "root" })).closest("li")!;
  const expander = await screen.findByRole("button", { name: /^Expand subchats of root/ });
  const badges = () =>
    within(row)
      .queryAllByTestId("session-state-badge")
      .map((badge) => badge.dataset.state);
  expect(badges()).toEqual(["awaiting", "error"]);
  act(() => setSessionDraft("one", { text: "child draft", files: [] }));
  expect(expander).toHaveAccessibleName(/2 approval prompts waiting.*New messages/);
  expect(row).not.toHaveTextContent("Draft");
  expect(row).toHaveAttribute("data-status-coverage", "partial");
  fireEvent.click(expander);
  expect(badges()).toEqual(["error"]);
  expect(row).not.toHaveTextContent("Draft");
  expect(row).not.toHaveAttribute("data-status-coverage");
  fireEvent.click(await screen.findByRole("button", { name: /^Expand subchats of one/ }));
  expect(badges()).toEqual(["error"]);
  fireEvent.click(screen.getByRole("button", { name: "Collapse subchats of root" }));
  expect(badges()).toEqual(["awaiting", "error"]);
  expect(row).not.toHaveTextContent("Draft");
});

it("shows the unloaded branch's recursive count and highest-priority badge without child reads", async () => {
  const member = {
    parent_id: "root",
    owned: true,
    status: "idle" as const,
    updated_at: 100,
    pending_elicitations_count: 2,
    viewer_last_seen: 100,
    latest_error: "clear" as const,
  };
  const root: BranchConversation = {
    ...rows[0],
    latest_error: "clear",
    sidebar_descendants: [
      { ...member, id: "one" },
      {
        ...member,
        id: "two",
        parent_id: "one",
        latest_error: "error",
        pending_elicitations_count: 0,
      },
    ],
  };
  vi.mocked(useConversations).mockReturnValue(conversationPage([root]));
  renderTree();
  const expander = await screen.findByRole("button", {
    name: /Expand subchats of root, 2 approval prompts waiting/,
  });
  expect(expander).toHaveClass("size-6");
  expect(within(expander).getByTestId("session-state-badge")).toHaveAttribute(
    "data-state",
    "error",
  );
  expect(
    vi
      .mocked(authenticatedFetch)
      .mock.calls.some(
        ([url]) => String(url).includes("/branch-children") || String(url).includes("/items"),
      ),
  ).toBe(false);
  fireEvent.click(expander);
  const hiddenCount = await screen.findByRole("button", { name: "Collapse subchats of root" });
  expect(hiddenCount).toHaveTextContent("");
  act(() => writeShowSubchatCounts(true));
  const expanded = await screen.findByRole("button", {
    name: "Collapse subchats of root, 2 subchats",
  });
  expect(expanded).toHaveTextContent("2");
  expect(within(expanded).queryByTestId("session-state-badge")).toBeNull();
});

it.each([false, true])(
  "excludes filtered and delegation-only facts, and never revives revoked members: revoked=%s",
  async (revoked) => {
    const visible = {
      id: "one",
      status: "idle" as const,
      updated_at: 100,
      pending_elicitations_count: 0,
      latest_error: null,
    };
    const hidden = {
      ...visible,
      id: "archived-or-filtered-out",
      status: "failed" as const,
      pending_elicitations_count: 5,
    };
    const parent = {
      ...rows[0],
      status: "running" as const,
      activity: {
        own_status: "idle" as const,
        descendant_running: true,
        descendants_complete: true,
        descendants: [
          ...(revoked ? [] : [visible]),
          { ...visible, id: "two", status: revoked ? ("running" as const) : ("idle" as const) },
          hidden,
          { ...visible, id: "delegation-only", status: "running" as const },
        ],
      },
    };
    vi.mocked(useConversations).mockReturnValue(
      conversationPage([
        { ...parent, has_sidebar_children: undefined },
        { ...rows[1], has_sidebar_children: undefined },
        { ...rows[2], has_sidebar_children: undefined },
      ]),
    );
    setSessionDraft(hidden.id, { text: "hidden browser draft", files: [] });
    markConversationUnread(hidden.id, 100);
    renderTree("root");
    const row = (await screen.findByRole("link", { name: "root" })).closest("li")!;
    await screen.findByRole("button", { name: "Expand subchats of root" });
    expect(within(row).queryAllByTestId("session-state-badge")).toHaveLength(0);
    expect(row).not.toHaveTextContent("Draft");
    expect(row).not.toHaveTextContent("New messages");
    expect(row).not.toHaveTextContent("approval prompts waiting");
    if (revoked) expect(row).toHaveAttribute("data-status-coverage", "partial");
  },
);

// TRIUNE-FULL-AUDIT-288090d30f27bc
it.skip.each(["menu", "context"])(
  "opens beside exactly once through the %s without ordinary navigation",
  async (entry) => {
    renderTree();
    const link = await screen.findByRole("link", { name: "root" });
    if (entry === "menu") {
      fireEvent.keyDown(
        within(link.closest("li")!).getByRole("button", { name: "Conversation actions" }),
        { key: "Enter" },
      );
    } else {
      fireEvent.contextMenu(link);
    }
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open to side" }));
    expect(actions.open).toHaveBeenCalledExactlyOnceWith("root", { beside: true });
  },
);

function nativeTransfer() {
  const data = new Map<string, string>();
  return {
    types: [SIDEBAR_CONVERSATION_DRAG_MIME],
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
    effectAllowed: "uninitialized",
    dropEffect: "none",
  };
}

// TRIUNE-FULL-AUDIT-0f4916130481a4
it.skip("exports the native docking payload and suppresses the drag's trailing click", async () => {
  renderTree();
  const link = await screen.findByRole("link", { name: "root" });
  const transfer = nativeTransfer();
  fireEvent.mouseDown(link, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.mouseMove(document, { clientX: 30, clientY: 40 });
  expect(document.body.querySelector('[class*="max-w-[16rem]"]')).toBeNull();
  expect(fireEvent.dragStart(link, { dataTransfer: transfer })).toBe(true);
  expect(JSON.parse(transfer.getData(SIDEBAR_CONVERSATION_DRAG_MIME))).toEqual({
    id: "root",
    title: "root",
  });
  expect(transfer.effectAllowed).toBe("copyMove");
  fireEvent.dragEnd(link, { dataTransfer: transfer });
  fireEvent.click(link);
  expect(actions.open).not.toHaveBeenCalled();
  fireEvent.pointerDown(link);
  fireEvent.click(link);
  expect(actions.open).toHaveBeenCalledExactlyOnceWith("root", undefined);
});

// TRIUNE-FULL-AUDIT-615884620c81f6
it.skip("keeps native project drops on the existing move path and clears canceled drags", async () => {
  actions.projects = [{ id: "alpha", name: "Alpha" }];
  renderTree();
  const link = await screen.findByRole("link", { name: "root" });
  const transfer = nativeTransfer();
  const folder = screen.getByRole("button", { name: "Alpha" });
  fireEvent.dragStart(link, { dataTransfer: transfer });
  expect(fireEvent.dragOver(folder, { dataTransfer: transfer })).toBe(false);
  fireEvent.drop(folder, { dataTransfer: transfer });
  expect(actions.move).toHaveBeenCalledExactlyOnceWith({ id: "root", project: "Alpha" });
  expect(actions.open).not.toHaveBeenCalled();
  actions.move.mockClear();
  fireEvent.dragStart(link, { dataTransfer: transfer });
  fireEvent.dragEnd(link, { dataTransfer: transfer });
  fireEvent.drop(folder, { dataTransfer: transfer });
  expect(actions.move).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-c14ecba25bb02c
it.skip("keeps native pinned-row reordering on the existing pin mutation path", async () => {
  actions.pinned = [
    conversation("pin-a", { labels: { "omnigent.pinned": "1000" } }),
    conversation("pin-b", { labels: { "omnigent.pinned": "2000" } }),
  ];
  renderTree();
  const source = await screen.findByRole("link", { name: "pin-a" });
  const target = await screen.findByRole("link", { name: "pin-b" });
  const transfer = nativeTransfer();
  fireEvent.dragStart(source, { dataTransfer: transfer });
  fireEvent.dragOver(target, { dataTransfer: transfer });
  expect(screen.getByTestId("pin-order-insertion")).toBeInTheDocument();
  fireEvent.drop(target, { dataTransfer: transfer });
  expect(actions.reorder).toHaveBeenCalledOnce();
  expect(actions.open).not.toHaveBeenCalled();
});

async function renderPlacementTree(topLevel = false) {
  const destination = branch("destination");
  const source = topLevel
    ? { ...rows[1], labels: { ...rows[1].labels, [SUBCHAT_PARENT_LABEL]: "" } }
    : rows[1];
  const allRows = [rows[0], source, destination, ...rows.slice(2)];
  vi.mocked(useConversations).mockReturnValue(conversationPage(allRows));
  mockBranchRoutes(allRows);
  const view = renderTree();
  if (!topLevel)
    fireEvent.click(await screen.findByRole("button", { name: "Expand subchats of root" }));
  const link = await screen.findByRole("link", { name: "one" });
  return {
    view,
    link,
    destination: screen.getByRole("link", { name: "destination" }),
  };
}

it("previews promotion and nesting during native mouse drags and ignores invalid and canceled drops", async () => {
  const { view, link, destination } = await renderPlacementTree();
  fireEvent.contextMenu(link);
  expect(await screen.findByRole("menuitem", { name: "Fork" })).toBeVisible();
  expect(screen.queryByRole("menuitem", { name: "Move under another chat…" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Make top-level" })).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

  const dataTransfer = nativeTransfer();
  const event = { dataTransfer };
  fireEvent.click(screen.getByRole("button", { name: "Expand subchats of one" }));
  const descendant = await screen.findByRole("link", { name: "two" });
  fireEvent.dragStart(link, event);
  await screen.findByText("Make top-level");
  fireEvent.dragOver(destination, event);
  expect(destination.closest("li")).toHaveAttribute("data-placement-over", "true");
  expect(within(destination.closest("li")!).getByText("Nest under destination")).toBeVisible();
  fireEvent.dragOver(descendant, event);
  expect(destination.closest("li")).not.toHaveAttribute("data-placement-over");
  fireEvent.drop(descendant, event);
  expect(actions.place).not.toHaveBeenCalled();

  fireEvent.dragStart(link, event);
  const promotion = await screen.findByText("Make top-level");
  fireEvent.dragOver(promotion, event);
  expect(promotion).toHaveAttribute("data-placement-over", "true");
  fireEvent.dragEnd(link, event);
  expect(promotion).not.toBeInTheDocument();
  expect(actions.place).not.toHaveBeenCalled();

  fireEvent.dragStart(link, event);
  fireEvent.drop(await screen.findByText("Make top-level"), event);
  expect(actions.place).toHaveBeenNthCalledWith(1, { id: "one", parentId: null });
  view.unmount();

  const promoted = await renderPlacementTree(true);
  fireEvent.dragStart(promoted.link, event);
  await act(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      }),
  );
  expect(screen.queryByText("Make top-level")).not.toBeInTheDocument();
  fireEvent.dragOver(promoted.destination, event);
  expect(promoted.destination.closest("li")).toHaveAttribute("data-placement-over", "true");
  fireEvent.drop(promoted.destination, event);
  expect(actions.place).toHaveBeenNthCalledWith(2, { id: "one", parentId: "destination" });
  expect(promoted.destination.closest("li")).not.toHaveAttribute("data-placement-over");
  expect(actions.move).not.toHaveBeenCalled();
  expect(actions.pin).not.toHaveBeenCalled();
  expect(actions.open).not.toHaveBeenCalled();
});

function mockPlacementGeometry() {
  const positions = new Map([
    ["root", 50],
    ["one", 90],
    ["destination", 130],
  ]);
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.tagName === "NAV") return new DOMRect(0, 0, 200, 200);
    const top =
      this.dataset.sidebarDrop === "subchat-placement"
        ? 10
        : positions.get(this.dataset.sidebarSessionId ?? "");
    return top === undefined ? new DOMRect() : new DOMRect(10, top, 180, 32);
  });
}

// TRIUNE-FULL-AUDIT-4f8d5d7a344a1e
it.skip("uses Space, arrow keys and Escape for keyboard placement", async () => {
  const { link, destination } = await renderPlacementTree();
  const geometry = mockPlacementGeometry();
  vi.useFakeTimers();
  try {
    link.focus();
    expect(link).toHaveAccessibleDescription(/Up or Down/);
    fireEvent.keyDown(link, { key: " ", code: "Space" });
    act(() => vi.advanceTimersByTime(20));
    const promotion = screen.getByText("Make top-level");
    expect(promotion).not.toHaveAttribute("data-placement-over");
    fireEvent.keyDown(link, { key: "ArrowUp", code: "ArrowUp" });
    expect(promotion).toHaveAttribute("data-placement-over", "true");
    fireEvent.keyDown(link, { key: "Escape", code: "Escape" });
    expect(promotion).not.toBeInTheDocument();
    expect(link).toHaveFocus();
    expect(actions.place).not.toHaveBeenCalled();

    fireEvent.keyDown(link, { key: " ", code: "Space" });
    act(() => vi.advanceTimersByTime(20));
    fireEvent.keyDown(link, { key: "ArrowDown", code: "ArrowDown" });
    expect(destination.closest("li")).toHaveAttribute("data-placement-over", "true");
    fireEvent.keyDown(link, { key: " ", code: "Space" });
    expect(actions.place).toHaveBeenCalledExactlyOnceWith({ id: "one", parentId: "destination" });
    expect(actions.open).not.toHaveBeenCalled();
  } finally {
    geometry.mockRestore();
    vi.useRealTimers();
  }
});

// TRIUNE-FULL-AUDIT-239a0e6667de28
it.skip("uses the hold-and-move sensor for touch placement and clears a canceled touch", async () => {
  const { link } = await renderPlacementTree();
  const geometry = mockPlacementGeometry();
  vi.useFakeTimers();
  try {
    const origin = { identifier: 1, target: link, clientX: 40, clientY: 105 };
    const atPromotion = { ...origin, clientY: 25 };
    function previewPromotion() {
      fireEvent.touchStart(link, { touches: [origin], changedTouches: [origin] });
      act(() => vi.advanceTimersByTime(320));
      fireEvent.touchMove(link, { touches: [atPromotion], changedTouches: [atPromotion] });
      act(() => vi.advanceTimersByTime(20));
      expect(
        screen.getByText("Make top-level", { selector: "[data-sidebar-drop]" }),
      ).toHaveAttribute("data-placement-over", "true");
    }

    previewPromotion();
    fireEvent.touchCancel(link, { touches: [], changedTouches: [atPromotion] });
    expect(screen.queryByText("Make top-level")).not.toBeInTheDocument();
    expect(actions.place).not.toHaveBeenCalled();

    previewPromotion();
    fireEvent.touchEnd(link, { touches: [], changedTouches: [atPromotion] });
    expect(actions.place).toHaveBeenCalledExactlyOnceWith({ id: "one", parentId: null });
    fireEvent.click(link);
    expect(actions.open).not.toHaveBeenCalled();
  } finally {
    geometry.mockRestore();
    vi.useRealTimers();
  }
});

it("loads hierarchy on demand, expands four levels, and retains navigation, menus and expansion on remount", async () => {
  const mounted = renderTree();
  await waitFor(() =>
    expect(screen.getByRole("link", { name: "root" })).toHaveAttribute("aria-current", "page"),
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Expand subchats of root" })).toBeInTheDocument(),
  );
  expect(
    vi
      .mocked(authenticatedFetch)
      .mock.calls.filter(([url]) => String(url).startsWith("/v1/sessions?")),
  ).toHaveLength(0);
  for (const id of ["root", "one", "two", "three"]) {
    // Each expansion reveals the next branch.
    // oxlint-disable-next-line no-await-in-loop
    fireEvent.click(await screen.findByRole("button", { name: `Expand subchats of ${id}` }));
  }
  const leaf = await screen.findByRole("link", { name: "four" });
  expect(leaf).toHaveClass("density-row", "density-tree-row");
  fireEvent.click(leaf);
  await waitFor(() =>
    expect(screen.getByRole("link", { name: "four" })).toHaveAttribute("aria-current", "page"),
  );
  expect(screen.getByRole("link", { name: /two/ })).not.toHaveAttribute("aria-current");
  expect(screen.queryByLabelText("Open elsewhere")).not.toBeInTheDocument();
  expect(document.querySelectorAll('[data-open-elsewhere="true"]')).toHaveLength(2);
  const row = leaf.closest("[data-sidebar-session-id]")!;
  fireEvent.contextMenu(within(row as HTMLElement).getByRole("link"));
  expect(await screen.findByRole("menuitem", { name: /Rename/ })).toBeInTheDocument();
  const inset = (row as HTMLElement).style.getPropertyValue("--sidebar-row-inset");
  fireEvent.click(screen.getByRole("menuitem", { name: /Rename/ }));
  const renameRow = screen.getByTestId("rename-conversation-input").closest("li")!;
  expect(renameRow.style.getPropertyValue("--sidebar-row-inset")).toBe(inset);
  expect(renameRow.querySelectorAll("[data-sidebar-tree-guide]")).toHaveLength(4);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  mounted.unmount();
  renderTree("four");
  expect(await screen.findByRole("link", { name: "four" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Collapse subchats of one" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  expect(screen.getByRole("button", { name: "Collapse subchats of one" })).toHaveClass("size-6");
});
it("never renders inaccessible ancestor titles and keeps an authorized orphan usable", async () => {
  const orphan = branch("authorized-orphan", "private-ancestor");
  vi.mocked(useConversations).mockReturnValue(conversationPage([orphan]));
  vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
    if (String(url).includes("branch-lineage"))
      return new Response(JSON.stringify({ title: "secret ancestor" }), { status: 403 });
    return new Response(JSON.stringify({ data: [], has_more: false }));
  });
  renderTree("authorized-orphan");
  await waitFor(() =>
    expect(authenticatedFetch).toHaveBeenCalledWith(
      "/v1/sessions/authorized-orphan/branch-lineage",
      { signal: expect.any(AbortSignal) },
    ),
  );
  expect(screen.queryByText("secret ancestor")).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "authorized-orphan" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(screen.queryByText("private-ancestor")).not.toBeInTheDocument();
});

it("shows a filed fork as a project peer and nests the unfiled subchat only once", async () => {
  actions.projects = [{ id: "alpha", name: "Alpha" }];
  const parent = { ...rows[0], project_id: "alpha" };
  const fork = { ...branch("fork", parent.id), labels: {}, project_id: parent.project_id };
  vi.mocked(useConversations).mockReturnValue(conversationPage([parent, fork, ...rows.slice(1)]));
  renderTree();
  fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
  const expand = await screen.findByRole("button", { name: "Expand subchats of root" });
  const peer = screen.getByRole("link", { name: "fork" });
  expect(peer.closest("li")!.parentElement).toBe(
    screen.getByRole("link", { name: "root" }).closest("li")!.parentElement,
  );
  expect(expand).toHaveTextContent("");
  fireEvent.contextMenu(peer);
  expect(await screen.findByRole("menuitem", { name: "Fork" })).toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: "Move under another chat…" })).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.queryByRole("link", { name: "one" })).toBeNull();
  fireEvent.click(expand);
  const child = await screen.findByRole("link", { name: "one" });
  expect(screen.getAllByRole("link", { name: "one" })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Alpha" }).closest("section")).toContainElement(child);
  expect(rows[1].project_id).toBeUndefined();
  expect(actions.move).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Alpha" }));
  expect(screen.queryByRole("link", { name: "one" })).toBeNull();
});

// TRIUNE-FULL-AUDIT-1097375db41975
it.skip.each(["pinned", "project"])(
  "retains explicit %s placement rather than nesting the child in another project",
  async (destination) => {
    actions.projects = [
      { id: "alpha", name: "Alpha" },
      { id: "beta", name: "Beta" },
    ];
    const child = {
      ...rows[1],
      ...(destination === "project"
        ? { project_id: "beta" }
        : { labels: { ...rows[1].labels, "omnigent.pinned": "1000" } }),
    };
    if (destination === "pinned") actions.pinned = [child];
    vi.mocked(useConversations).mockReturnValue(
      conversationPage([
        { ...rows[0], project_id: "alpha", has_sidebar_children: false },
        child,
        ...rows.slice(2),
      ]),
    );
    renderTree();
    fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
    await screen.findByRole("link", { name: "root" });
    expect(screen.queryByRole("button", { name: "Expand subchats of root" })).toBeNull();
    if (destination === "project") fireEvent.click(screen.getByRole("button", { name: "Beta" }));
    const expand = await screen.findByRole("button", { name: "Expand subchats of one" });
    expect(expand).toHaveTextContent("");
    fireEvent.click(expand);
    expect(await screen.findByRole("link", { name: "two" })).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "one" })).toHaveLength(1);
    expect(screen.getAllByRole("link", { name: "two" })).toHaveLength(1);
    expect(actions.move).not.toHaveBeenCalled();
  },
);

// TRIUNE-FULL-AUDIT-29ed5a9ca4e856
it.skip("keeps an unfiled child reachable when its parent's archived project is hidden", async () => {
  actions.projects = [{ id: "alpha", name: "Alpha", archived: true }];
  vi.mocked(useConversations).mockReturnValue(
    conversationPage([{ ...rows[0], project_id: "alpha" }, ...rows.slice(1)]),
  );
  renderTree();
  expect(await screen.findByRole("link", { name: "one" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Alpha" })).toBeNull();
  expect(screen.queryByRole("link", { name: "root" })).toBeNull();
});

// TRIUNE-FULL-AUDIT-125a065092c988
it.skip("respects a hidden child project without hiding its individually unfiled descendants", async () => {
  actions.projects = [
    { id: "alpha", name: "Alpha" },
    { id: "beta", name: "Beta", archived: true },
  ];
  vi.mocked(useConversations).mockReturnValue(
    conversationPage([
      { ...rows[0], project_id: "alpha", has_sidebar_children: false },
      { ...rows[1], project_id: "beta" },
      ...rows.slice(2),
    ]),
  );
  renderTree();
  fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
  await screen.findByRole("link", { name: "root" });
  expect(screen.queryByRole("button", { name: "Expand subchats of root" })).toBeNull();
  expect(screen.queryByRole("link", { name: "one" })).toBeNull();
  expect(await screen.findByRole("link", { name: "two" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Beta" })).toBeNull();
});

it.each(["two", "native-child"])(
  "keeps the saved layout owner selected while %s is focused",
  async (focused) => {
    renderTree(focused, "root");
    const owner = await screen.findByRole("link", { name: "root" });
    expect(owner).toHaveAttribute("aria-current", "page");
    expect(screen.getAllByRole("link").filter((row) => row.hasAttribute("aria-current"))).toEqual([
      owner,
    ]);
  },
);

// TRIUNE-FULL-AUDIT-1555a6314b9073
it.skip("does not substitute the focused chat when the layout explicitly has no owner", async () => {
  renderTree("two", null);
  await screen.findByRole("link", { name: "root" });
  expect(
    screen.getAllByRole("link").filter((row) => row.hasAttribute("aria-current")),
  ).toHaveLength(0);
});

// TRIUNE-FULL-AUDIT-a66c4e57dc2f99
it.skip("keeps unchanged rows out of workbench focus and selection updates", async () => {
  vi.mocked(useConversations).mockReturnValue(
    conversationPage([rows[0], branch("destination"), branch("other")]),
  );
  const view = renderTree("root", "root");
  const root = await screen.findByRole("link", { name: "root" });
  const destination = screen.getByRole("link", { name: "destination" });
  expect(screen.getByRole("button", { name: "Expand subchats of root" })).toBeVisible();
  expect(root).toHaveAttribute("aria-current", "page");
  actions.renderedRow.mockClear();

  view.focusConversation("two");
  expect(root).toHaveAttribute("aria-current", "page");
  expect(actions.renderedRow).not.toHaveBeenCalled();

  fireEvent.click(destination);
  expect(actions.open).toHaveBeenCalledExactlyOnceWith("destination", undefined);
  expect(destination).toHaveAttribute("aria-current", "page");
  expect(root).not.toHaveAttribute("aria-current");
  expect(actions.renderedRow).toHaveBeenCalledWith("root");
  expect(actions.renderedRow).toHaveBeenCalledWith("destination");
  expect(actions.renderedRow).not.toHaveBeenCalledWith("other");
  actions.renderedRow.mockClear();

  view.navigateTo("/c/destination");
  expect(destination).toHaveAttribute("aria-current", "page");
  expect(actions.renderedRow).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-8d9e921883a84a
it.skip("opens middle-clicked sessions as tabs while normal selection opens the chat layout", async () => {
  renderTree("two", "root");
  const root = await screen.findByRole("link", { name: "root" });
  fireEvent.mouseDown(root, { button: 1 });
  expect(actions.open).not.toHaveBeenCalled();
  fireEvent(root, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  expect(actions.open).toHaveBeenCalledExactlyOnceWith("root", { mode: "tab" });
  actions.open.mockClear();
  fireEvent.click(root);
  expect(actions.open).toHaveBeenCalledExactlyOnceWith("root", undefined);
});

// TRIUNE-FULL-AUDIT-7699c221dce350
it.skip("places Search immediately after Inbox and reuses the provided global search callback", async () => {
  const openSearch = vi.fn();
  renderTree("root", undefined, openSearch);
  const search = await screen.findByRole("button", { name: "Search" });
  const inbox = screen.getByRole("link", { name: "Inbox" });
  expect(inbox.nextElementSibling).toBe(search);
  fireEvent.click(search);
  expect(openSearch).toHaveBeenCalledTimes(1);
  expect(search).toHaveClass("font-normal");
  expect(screen.getByRole("link", { name: "root" }).querySelector("span.relative")).toHaveClass(
    "font-normal",
  );
});

// TRIUNE-FULL-AUDIT-231ada6d4f73a8
it.skip("keeps ancestors collapsed when focusing a durable descendant", async () => {
  renderTree("four");
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Expand subchats of root" })).toHaveTextContent(""),
  );
  expect(screen.queryByRole("link", { name: "one" })).toBeNull();
});

it.each([
  { own: "idle" as const, descendant: true, expandedState: null },
  { own: "running" as const, descendant: true, expandedState: "running" },
  { own: "failed" as const, descendant: true, expandedState: "error" },
  { own: "idle" as const, descendant: null, expandedState: null },
])(
  "hides only descendant activity when children expand: own=$own, descendant=$descendant",
  async ({ own, descendant, expandedState }) => {
    vi.mocked(useConversations).mockReturnValue(
      conversationPage([
        {
          ...rows[0],
          has_sidebar_children: undefined,
          status: descendant ? "running" : own,
          activity: {
            own_status: own,
            descendant_running: descendant,
            descendants_complete: descendant !== null,
            descendants: descendant
              ? [{ id: "one", status: "running", updated_at: 100, pending_elicitations_count: 0 }]
              : [],
          },
        },
        ...rows.slice(1).map((row) => ({ ...row, has_sidebar_children: undefined })),
      ]),
    );
    renderTree("two");
    const row = (await screen.findByRole("link", { name: "root" })).closest("li")!;
    const expand = await screen.findByRole("button", { name: /^Expand subchats of root/ });
    const before = within(row).queryAllByTestId("session-state-badge");
    if (own === "running" || (descendant && own === "idle"))
      expect(before.map((badge) => badge.dataset.state)).toContain("running");
    else if (own === "failed") {
      expect(before.map((badge) => badge.dataset.state)).toEqual(["running", "error"]);
    } else expect(before).toHaveLength(0);
    fireEvent.click(expand);
    const after = within(row).queryByTestId("session-state-badge");
    if (expandedState) expect(after).toHaveAttribute("data-state", expandedState);
    else expect(after).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Collapse subchats of root" }));
    if (own === "idle" && descendant)
      expect(within(row).getByTestId("session-state-badge")).toHaveAttribute(
        "data-state",
        "running",
      );
  },
);

// TRIUNE-FULL-AUDIT-4138f9567adac8
it.skip("keeps Search chips and ARIA synchronized with Find remapping and unbinding", async () => {
  renderTree("root", undefined, vi.fn());
  const search = await screen.findByRole("button", { name: "Search" });
  const binding = readEffectiveBindings().find((row) => row.command === "find")!;
  expect(search).toHaveAttribute("aria-keyshortcuts");
  act(() => {
    writeKeybindingOverrides({
      [binding.id]: {
        when: binding.when,
        stroke: { modifiers: ["Alt"] as const, match: { key: "j" } },
      },
    });
  });
  expect(search).toHaveAttribute("aria-keyshortcuts", "Alt+j");
  expect(search.querySelectorAll("kbd")).toHaveLength(2);
  expect(search).toHaveTextContent("J");
  act(() => {
    writeKeybindingOverrides({ [binding.id]: null });
  });
  const unbound = screen.getByRole("button", { name: "Search" });
  expect(unbound).not.toHaveAttribute("aria-keyshortcuts");
  expect(unbound.querySelector("kbd")).toBeNull();
});
