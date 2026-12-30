// Modified for Triune.
import { Profiler, useEffect, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FolderSearchIcon } from "lucide-react";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationView } from "./ConversationView";
import { BubbleView } from "@/components/chat/chatBubbleParts";
import type { Bubble } from "@/lib/renderItems";
import { DockWorkspace, type DockWorkspaceProps } from "./DockWorkspace";
import {
  addDockView,
  arrangeDockViews,
  createDockLayout,
  resizeDockSplit,
  type DockView,
} from "./dockLayout";
import { WorkbenchProvider } from "./WorkbenchContext";
import { CapturedFileActions } from "./CapturedFileActions";

const sessionDisplay = vi.hoisted(() => ({
  title: "Chat A" as string | null,
  labels: {} as Record<string, string>,
}));
const uiOpenFile = vi.hoisted(() => vi.fn());

vi.mock("./ScopedConversationSurface", () => ({ ScopedConversationSurface: () => null }));
vi.mock("@/hooks/useSession", () => ({
  useSession: () => ({
    session: {
      id: "chat",
      title: sessionDisplay.title,
      status: "idle",
      labels: sessionDisplay.labels,
      createdAt: 1,
      permissionLevel: 4,
      agentId: "agent",
      workspace: "/project",
      parentSessionId: null,
    },
  }),
}));
vi.mock("@/hooks/useAgents", () => ({ useSessionAgent: () => ({ data: undefined }) }));
vi.mock("@/hooks/usePermissions", () => ({ useCanEdit: () => true }));
vi.mock("@/hooks/useSessionActionRestrictions", () => ({
  useSessionActionRestrictions: () => ({}),
}));
vi.mock("@/hooks/RunnerHealthProvider", () => ({
  useRunnerHealthRegistration: () => {},
  useSessionRunnerOnline: () => true,
}));
vi.mock("@/hooks/useBrowserAgentRelay", () => ({ useBrowserAgentRelay: () => {} }));
vi.mock("@/hooks/useUiOpenFile", () => ({ useUiOpenFile: uiOpenFile }));
vi.mock("@/shell/ContextSearchContext", () => ({ useContextSearch: () => null }));
vi.mock("@/shell/HeaderConversationMenu", () => ({
  HeaderConversationMenu: ({ onShare }: { onShare: () => void }) => (
    <button type="button" onClick={onShare}>
      Share
    </button>
  ),
}));
vi.mock("@/components/PermissionsModal", () => ({
  PermissionsModal: ({ open }: { open: boolean }) => (open ? <div>Sharing dialog</div> : null),
}));
vi.mock("./viewCommands", () => ({ useViewCommands: () => {} }));

afterEach(() => {
  uiOpenFile.mockClear();
  sessionDisplay.title = "Chat A";
  sessionDisplay.labels = {};
  cleanup();
  document.body.innerHTML = "";
});

it("routes phone title actions to the chosen pane and discards interrupted choices", async () => {
  const user = userEvent.setup();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const chat = {
    id: "chat",
    title: "Chat A",
    kind: "conversation",
    resource: { conversationId: "chat" },
  };
  const file = { id: "note", title: "notes.py", kind: "preview", resource: { path: "notes.py" } };
  const initial = createDockLayout([chat]);
  const split = arrangeDockViews(initial, "rows");
  const finder = { id: "open-files", label: "Finder", icon: FolderSearchIcon, run: vi.fn() };
  const open = vi.fn<NonNullable<DockWorkspaceProps["onOpenAction"]>>();
  const pin = vi.fn();
  const guard = vi.fn().mockResolvedValue(false);
  const update = vi.fn<DockWorkspaceProps["onLayoutChange"]>();
  const mobileActions = { sidebarOpen: false, onToggleSidebar: vi.fn(), onSearch: vi.fn() };
  const renderDock = (layout = split, mobile = true) => (
    <QueryClientProvider client={client}>
      <DockWorkspace
        layout={layout}
        onLayoutChange={update}
        mobileActions={mobile ? mobileActions : undefined}
        onPinView={pin}
        onBeforeClose={guard}
        openActions={[finder]}
        onOpenAction={open}
        renderView={(view, state) =>
          view.id === chat.id ? <ConversationView conversationId="chat" {...state} /> : <p>File</p>
        }
      />
    </QueryClientProvider>
  );
  const { rerender } = render(renderDock());
  const bar = () => within(screen.getByRole("banner", { name: "Application" }));
  const trigger = () => bar().getByRole("button", { name: /^(Chat|Finder)/ });
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(trigger()).toHaveAccessibleName("Chat + Empty");
  await user.click(bar().getByRole("button", { name: "Open navigation" }));
  expect(mobileActions.onToggleSidebar).toHaveBeenCalledOnce();
  const sheet = () => within(screen.getByRole("dialog", { name: "Views" }));
  const action = (name: string | RegExp) => sheet().getByRole("button", { name });
  await user.click(trigger());
  await user.click(action(/Empty.*Bottom pane/));
  await user.keyboard("{Escape}");
  await waitFor(() => expect(trigger()).toHaveFocus());
  expect(open).not.toHaveBeenCalled();
  await user.click(trigger());
  await user.click(action("Finder"));
  expect(open).toHaveBeenLastCalledWith(split.panes[0].id, finder, expect.any(Function));
  act(() => open.mock.calls[0][2]!(false));
  expect(trigger()).toHaveFocus();
  await user.click(trigger());
  await user.click(action(/Empty.*Bottom pane/));
  await user.click(action("Finder"));
  expect(open).toHaveBeenLastCalledWith(split.panes[1].id, finder, expect.any(Function));
  expect(finder.run).not.toHaveBeenCalled();
  const files = { id: "files", title: "Project files", kind: "files", resource: {} };
  const opened = addDockView(split, files, { paneId: split.panes[1].id });
  rerender(renderDock(opened));
  act(() => open.mock.calls[1][2]!(true));
  expect(trigger()).toHaveFocus();
  expect(trigger()).toHaveAccessibleName("Chat + Finder");
  await user.click(bar().getByRole("button", { name: "Search or run a command" }));
  expect(mobileActions.onSearch).toHaveBeenCalledWith(files.id);
  rerender(renderDock(createDockLayout([chat, file])));
  expect(trigger()).toHaveAccessibleName("Chat A");
  expect(bar().getByRole("navigation", { name: "Conversation ancestry" })).toContainElement(
    trigger(),
  );
  expect(bar().queryByRole("button", { name: "Search or run a command" })).toBeNull();
  await user.click(bar().getByRole("button", { name: "Open navigation" }));
  expect(mobileActions.onToggleSidebar).toHaveBeenCalledTimes(2);
  await user.click(trigger());
  await user.click(action("Pin notes.py"));
  expect(pin).toHaveBeenCalledWith(file.id);
  expect(action("Pin notes.py")).toHaveFocus();
  await user.click(action("Close notes.py"));
  expect(guard).toHaveBeenCalledWith(file);
  await waitFor(() => expect(trigger()).toHaveFocus());
  expect(update).not.toHaveBeenCalled();
  const switchToFinder = async (layout: typeof initial) => {
    rerender(renderDock(layout));
    update.mockImplementation((next) => {
      rerender(renderDock(typeof next === "function" ? next(layout) : next));
    });
    trigger().focus();
    await user.keyboard("{Enter}");
    action(/^Project files/).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(trigger()).toHaveFocus());
    expect(screen.getByRole("tabpanel", { name: files.title })).toHaveAttribute(
      "data-focused",
      "true",
    );
    await user.click(trigger());
    expect(action(/^Project files/)).toHaveAttribute("aria-current", "true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger()).toHaveFocus());
  };
  await switchToFinder(arrangeDockViews(createDockLayout([chat, file, files]), "rows"));
  await switchToFinder(createDockLayout([chat, files]));
  rerender(renderDock(initial));
  await user.click(trigger());
  rerender(renderDock(initial, false));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("tab", { name: chat.title })).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("button", { name: "Chat A" })).toBeNull();
  rerender(renderDock(initial));
  expect(trigger()).toHaveAttribute("aria-expanded", "false");
});

it("keeps all phone tools reachable across moves, collapsed splits and account changes", async () => {
  const user = userEvent.setup();
  const finder = { id: "files", title: "Finder", kind: "files", resource: {} };
  const terminal = { id: "shell", title: "Shell", kind: "terminal", resource: {} };
  const secondLayout = createDockLayout([finder]);
  const mobileActions = { sidebarOpen: false, onToggleSidebar: vi.fn(), onSearch: vi.fn() };
  const open = vi.fn<NonNullable<DockWorkspaceProps["onOpenAction"]>>();
  function Phone({ scope }: { scope: string }) {
    const [layout, setLayout] = useState(() => createDockLayout([finder, terminal]));
    return (
      <DockWorkspace
        compact
        scopeKey={scope}
        layout={scope === "first" ? layout : secondLayout}
        onLayoutChange={setLayout}
        onLayoutPreset={(preset) => setLayout((previous) => arrangeDockViews(previous, preset))}
        mobileActions={mobileActions}
        openActions={[{ id: "new", label: "New Session", icon: FolderSearchIcon, run: vi.fn() }]}
        onOpenAction={open}
        renderView={(view) => <p>{view.title}</p>}
      />
    );
  }
  const { rerender } = render(<Phone scope="first" />);
  const bar = () => within(screen.getByRole("banner", { name: "Application" }));
  const choose = (name: string) => user.click(bar().getByRole("button", { name }));
  const dialog = () => within(screen.getByRole("dialog", { name: "Views" }));
  const action = (name: string | RegExp) => dialog().getByRole("button", { name });
  await choose("Finder");
  await user.click(action("Move Shell"));
  await user.click(action("Move up"));
  expect(screen.getByRole("tabpanel", { name: "Shell" })).toBeVisible();
  await choose("Terminal");
  const rows = dialog().getAllByRole("button", { name: /^(Shell|Finder)$/ });
  expect(rows.map((row) => row.textContent)).toEqual(["Shell", "Finder"]);
  await user.click(action("Two columns"));
  await choose("Terminal + Finder");
  await user.click(action(/^Finder\s?Right pane$/));
  expect(screen.getByRole("tabpanel", { name: "Finder" })).toBeVisible();
  expect(screen.queryByRole("tabpanel", { name: "Shell" })).toBeNull();
  await choose("Terminal + Finder");
  await user.click(action("New Session"));
  expect(open).toHaveBeenCalledWith(
    "pane-1",
    expect.objectContaining({ id: "new" }),
    expect.any(Function),
  );
  await choose("Terminal + Finder");
  rerender(<Phone scope="second" />);
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => open.mock.calls[0][2]!(true));
  expect(bar().getByRole("button", { name: "Finder" })).not.toHaveFocus();
});

// TRIUNE-FULL-AUDIT-e9d9b78e456ae9
it.skip("delegates a file request to the owning view and respects known workspace unavailability", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const openView = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <CapturedFileActions
        conversationId="chat"
        viewId="chat-view"
        openView={openView}
        registerGuard={() => () => {}}
      >
        <ConversationView conversationId="chat" focused />
      </CapturedFileActions>
    </QueryClientProvider>,
  );
  const [id, enabled, open] = uiOpenFile.mock.calls.at(-1)!;
  expect([id, enabled]).toEqual(["chat", true]);
  client.setQueryData(["workspace-environment", "chat"], { available: false });
  open("notes.txt");
  expect(openView).not.toHaveBeenCalled();
  client.setQueryData(
    ["workspace-environment", "chat"],
    { available: false },
    { updatedAt: Date.now() - 61_000 },
  );
  open("notes.txt");
  await Promise.resolve();
  expect(openView).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "preview", conversationId: "chat", path: "notes.txt" }),
  );
});

// TRIUNE-FULL-AUDIT-0a6de17bfff59b
it.skip("keeps its own header without remounting the chat", () => {
  const mounted = vi.fn();
  const unmounted = vi.fn();
  function Draft() {
    const [text, setText] = useState("");
    useEffect(() => {
      mounted();
      return unmounted;
    }, []);
    return (
      <textarea aria-label="Draft" value={text} onChange={(event) => setText(event.target.value)} />
    );
  }
  const view = () => (
    <ConversationView conversationId="chat" focused>
      <Draft />
    </ConversationView>
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container, rerender, unmount } = render(view(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const input = screen.getByRole("textbox", { name: "Draft" });
  fireEvent.change(input, { target: { value: "Unsent message" } });
  expect(
    within(container).getByRole("navigation", { name: "Conversation ancestry" }),
  ).toHaveTextContent("Chat A");
  rerender(view());
  fireEvent.click(within(container).getByRole("button", { name: "Share" }));
  expect(screen.getByText("Sharing dialog")).toBeInTheDocument();
  expect(
    within(container).getByRole("navigation", { name: "Conversation ancestry" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Draft" })).toBe(input);
  expect(input).toHaveValue("Unsent message");
  expect(mounted).toHaveBeenCalledOnce();
  expect(unmounted).not.toHaveBeenCalled();
  unmount();
  expect(unmounted).toHaveBeenCalledOnce();
});

// TRIUNE-FULL-AUDIT-7347a4617eb920
it.skip("does not commit an unchanged assistant bubble when focus, visibility or a header dialog changes", () => {
  const committed = vi.fn();
  const bubble: Extract<Bubble, { kind: "assistant" }> = {
    kind: "assistant",
    responseId: "response",
    stableId: "response",
    lifecycle: "completed",
    error: null,
    items: [{ kind: "text", itemId: "answer", text: "Retained answer", final: true }],
  };
  const content = (
    <Profiler id="retained-assistant" onRender={committed}>
      <BubbleView bubble={bubble} isLastAssistant={false} />
    </Profiler>
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (visible: boolean, focused: boolean) => (
    <ConversationView conversationId="chat" visible={visible} focused={focused}>
      {content}
    </ConversationView>
  );
  const { rerender } = render(view(true, true), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  expect(committed).toHaveBeenCalled();
  committed.mockClear();
  rerender(view(false, false));
  rerender(view(true, true));
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  expect(screen.getByText("Sharing dialog")).toBeInTheDocument();
  expect(committed).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-9489d9993e94b9
it.skip("keeps hidden assistant bubbles and resources at zero commits for an unrelated file opening and resize", () => {
  const committed = vi.fn();
  const resourceRender = vi.fn();
  const openView = vi.fn();
  const registerGuard = () => () => {};
  const a: DockView = {
    id: "a",
    title: "A",
    kind: "conversation",
    resource: { conversationId: "a" },
  };
  const b: DockView = {
    id: "b",
    title: "B",
    kind: "conversation",
    resource: { conversationId: "b" },
  };
  const bubble: Extract<Bubble, { kind: "assistant" }> = {
    kind: "assistant",
    responseId: "answer",
    stableId: "answer",
    lifecycle: "completed",
    error: null,
    items: [{ kind: "text", itemId: "answer", text: "Retained answer", final: true }],
  };
  const renderView: DockWorkspaceProps["renderView"] = (view, state) => {
    resourceRender(view.id);
    return view.kind === "conversation" ? (
      <CapturedFileActions
        conversationId={view.id}
        viewId={view.id}
        openView={openView}
        registerGuard={registerGuard}
      >
        <ConversationView conversationId={view.id} visible={state.visible} focused={state.focused}>
          <Profiler id={view.id} onRender={(id) => committed(id)}>
            <BubbleView bubble={bubble} isLastAssistant={false} />
          </Profiler>
        </ConversationView>
      </CapturedFileActions>
    ) : (
      <p>File editor</p>
    );
  };
  let layout = createDockLayout([a]);
  const view = () => (
    <WorkbenchProvider
      value={{
        openConversation: () => {},
        openView: () => {},
        focusedConversationId: "a",
        openConversationIds: ["a"],
      }}
    >
      <DockWorkspace
        layout={layout}
        renderView={renderView}
        retainedViews={[a, b]}
        onLayoutChange={() => {}}
      />
    </WorkbenchProvider>
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { rerender } = render(view(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  committed.mockClear();
  resourceRender.mockClear();
  layout = addDockView(
    layout,
    { id: "file", kind: "preview", title: "File", resource: { path: "/file.ts" } },
    { edge: "right" },
  );
  rerender(view());
  expect(resourceRender.mock.calls.map(([id]) => id)).toEqual(["a", "file"]);
  expect(committed.mock.calls.map(([id]) => id)).not.toContain("b");
  committed.mockClear();
  resourceRender.mockClear();
  layout = resizeDockSplit(layout, [], 0.7);
  rerender(view());
  expect(resourceRender).not.toHaveBeenCalled();
  expect(committed).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-0cce536996d6c3
it.skip("uses the shared chat display fallback instead of a generic label or internal identity", () => {
  sessionDisplay.title = null;
  sessionDisplay.labels = { "triune.wrapper": "codex-native-ui" };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConversationView conversationId="chat" focused />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("navigation", { name: "Conversation ancestry" })).toHaveTextContent(
    "Codex",
  );
});
