// Modified for Triune.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSessionShellResources } from "@/hooks/useSessionShellResources";
import type * as ShellResourcesModule from "@/hooks/useSessionShellResources";
import { useChatActivity, type ChatActivityEntry } from "@/hooks/useChatActivity";
import { useChildSessionTree, type ChildSessionInfo } from "@/hooks/useChildSessions";
import type * as Notifications from "@/lib/notifications";
import { toast, getNotificationSnapshot } from "@/lib/notifications";
import { useNativeChildCapabilities } from "@/hooks/useNativeChildCapabilities";
import { authenticatedFetch } from "@/lib/identity";
import { WorkbenchProvider } from "@/workbench/WorkbenchContext";
import {
  ChatActivityPanel,
  ActivityNavigation,
  type ChatActivityPanelProps,
} from "./ChatActivityPanel";

vi.mock("@/hooks/useSessionShellResources", async (original) => ({
  ...(await original<typeof ShellResourcesModule>()),
  useSessionShellResources: vi.fn(),
}));
vi.mock("@/hooks/useChatActivity", () => ({ useChatActivity: vi.fn() }));
vi.mock("@/hooks/useNativeChildCapabilities", () => ({ useNativeChildCapabilities: vi.fn() }));
vi.mock("@/hooks/useChildSessions", () => ({
  useChildSessionTree: vi.fn(),
  childSessionsQueryKey: (id: string) => ["conversation", id, "child_sessions"],
}));
vi.mock("@/lib/notifications", async (original) => ({
  ...(await original<typeof Notifications>()),
  toast: { error: vi.fn() },
}));
vi.mock("@/lib/identity", () => ({
  authenticatedFetch: vi.fn(),
  getCurrentUserId: () => "activity-test-viewer",
}));
vi.mock("@/components/blocks/PeerMessage", () => ({ PeerMessage: () => <div>Peer message</div> }));
vi.mock("./SubagentsGraphView", () => ({
  SubagentsGraphView: ({ rootSessionId }: { rootSessionId: string }) => (
    <div>Graph for {rootSessionId}</div>
  ),
}));

const query = vi.mocked(useChatActivity);
const refetch = vi.fn();
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
function entry(overrides: Partial<ChatActivityEntry> = {}): ChatActivityEntry {
  return {
    id: "shell",
    kind: "terminal",
    session_id: "origin-chat",
    terminal_id: "terminal_bash_a",
    name: "bash",
    state: "running",
    owner_kind: "chat",
    owner_id: "origin-chat",
    ...overrides,
  };
}
function child(overrides: Partial<ChildSessionInfo> = {}): ChildSessionInfo {
  return {
    id: "james",
    title: "reviewer:check",
    tool: "James",
    session_name: "check",
    task_summary: "Check navigation",
    current_task_status: "in_progress",
    busy: true,
    last_message_preview: null,
    pending_elicitations_count: 0,
    updated_at: 200,
    ...overrides,
  };
}
function agents(children: ChildSessionInfo[]) {
  vi.mocked(useChildSessionTree).mockReturnValue({
    children,
    isLoading: false,
    error: null,
    parents: new Map(),
    expandable: new Set(),
  });
}
function activity(entries: ChatActivityEntry[], extra: Record<string, unknown> = {}) {
  query.mockReturnValue({
    data: { data: entries, coverage: "complete" },
    isLoading: false,
    error: null,
    refetch,
    ...extra,
  } as unknown as ReturnType<typeof useChatActivity>);
}
function panel(props: Partial<ChatActivityPanelProps> = {}) {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChatActivityPanel conversationId="selected-chat" rootSessionId="root-chat" {...props} />
      </MemoryRouter>
    </QueryClientProvider>
  );
}
function stopByMouse(name: string) {
  const pill = screen.getByRole("button", { name: `Stop actions for ${name}` });
  fireEvent.pointerDown(pill, { pointerType: "mouse", button: 0 });
  fireEvent.click(pill, { detail: 1 });
}
function options() {
  fireEvent.pointerDown(screen.getByRole("button", { name: "Orchestration options" }), {
    button: 0,
    ctrlKey: false,
  });
  return within(screen.getByRole("menu"));
}
function choose(value: string) {
  fireEvent.click(options().getByRole("menuitemradio", { name: value }));
}

// TRIUNE-FULL-AUDIT-7621ca66546848
it.skip("moves filters into the existing menu at narrow pane widths and preserves the chosen category", () => {
  let width = 500;
  const resizeCallbacks = new Set<() => void>();
  const resize = () => resizeCallbacks.forEach((measure) => measure());
  const available = vi
    .spyOn(HTMLElement.prototype, "clientWidth", "get")
    .mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-activity-header") ? width : 0;
    });
  const filters = vi
    .spyOn(HTMLElement.prototype, "scrollWidth", "get")
    .mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-activity-filter") ? 180 : 0;
    });
  const actions = vi
    .spyOn(HTMLElement.prototype, "offsetWidth", "get")
    .mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-activity-actions") ? 28 : 0;
    });
  const previousObserver = globalThis.ResizeObserver;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe(target: Element) {
        if (target.hasAttribute("data-activity-header")) resizeCallbacks.add(this.callback);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  try {
    render(panel());
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    width = 280;
    act(() => resize());
    expect(screen.queryByRole("group", { name: "Orchestration filter" })).toBeNull();
    expect(options().getByRole("menuitemradio", { name: "Agents" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Shells" }));
    width = 500;
    act(() => resize());
    expect(screen.getByRole("button", { name: "Shells" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("group", { name: "Orchestration filter" })).toBeVisible();
  } finally {
    cleanup();
    available.mockRestore();
    filters.mockRestore();
    actions.mockRestore();
    vi.stubGlobal("ResizeObserver", previousObserver);
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useSessionShellResources).mockReturnValue({
    data: undefined,
    error: null,
    isLoading: false,
  } as ReturnType<typeof useSessionShellResources>);
  agents([]);
  vi.mocked(useNativeChildCapabilities).mockReturnValue({
    data: undefined,
    error: null,
  } as ReturnType<typeof useNativeChildCapabilities>);
  activity([]);
});
afterEach(() => {
  cleanup();
  client.clear();
});

// TRIUNE-FULL-AUDIT-57e414c85ef8df
it("keeps agent actions and shell rows in place during tool activity", () => {
  agents([
    child({ id: "older", tool: "Older", created_at: 100, updated_at: 100 }),
    child({
      id: "failed",
      tool: "Failed agent",
      busy: false,
      current_task_status: "failed",
      created_at: 300,
      updated_at: 300,
    }),
    child({ created_at: 200, busy: false, current_task_status: "completed" }),
  ]);
  const shells = [
    entry({ started_at: 100 }),
    entry({ id: "idle", terminal_id: "idle", name: "idle shell", state: "idle", started_at: 300 }),
    entry({
      id: "past",
      terminal_id: "past",
      name: "old shell",
      state: "exited",
      started_at: 350,
      ended_at: 400,
    }),
    entry({ id: "lost", terminal_id: "lost", name: "lost shell", state: "disconnected" }),
  ];
  activity(shells);
  const open = vi.fn();
  const { container, rerender } = render(panel({ onOpenAgent: open }));
  const agentRows = within(screen.getByRole("list", { name: "Agents" })).getAllByRole("listitem");
  expect(
    agentRows.map(
      (row) => row.querySelector(".resource-text > :first-child > :first-child")?.textContent,
    ),
  ).toEqual(["Older", "James", "Failed agent"]);
  expect(agentRows[2]).toHaveTextContent("Failed");
  expect(agentRows[1]).toHaveTextContent("Completed");
  const shellRows = within(screen.getByRole("list", { name: "Shells" })).getAllByRole("listitem");
  expect(
    shellRows.map((row) => row.querySelector(".min-w-0.flex-1")?.firstElementChild?.textContent),
  ).toEqual(["old shell", "idle shell", "bash", "lost shell"]);
  expect(shellRows[3]).toHaveTextContent("Disconnected");
  const older = child({
    id: "older",
    tool: "Older",
    created_at: 100,
    updated_at: 500,
    busy: false,
    current_task_status: "completed",
  });
  agents([
    child({ id: "new", tool: "New agent", created_at: 400 }),
    older,
    child({ id: "failed", tool: "Failed agent", created_at: 300, updated_at: 300 }),
    child({ created_at: 200 }),
  ]);
  activity([...shells, entry({ kind: "command", id: "build", name: "build", started_at: 500 })]);
  rerender(panel({ onOpenAgent: open }));
  const currentAgents = within(screen.getByRole("list", { name: "Agents" })).getAllByRole(
    "listitem",
  );
  expect(currentAgents.map((row) => row.dataset.agentId)).toEqual([
    "older",
    "james",
    "failed",
    "new",
  ]);
  agentRows.forEach((row, index) => expect(currentAgents[index]).toBe(row));
  expect(currentAgents[0]).toHaveTextContent("Completed");
  fireEvent.click(
    within(currentAgents[0]).getByRole("button", { name: "Open chat beside · Older" }),
  );
  expect(open).toHaveBeenCalledWith(older);
  const currentShells = within(screen.getByRole("list", { name: "Shells" })).getAllByRole(
    "listitem",
  );
  expect(currentShells[2]).toBe(shellRows[2]);
  expect(container.querySelectorAll(".workspace-control-header")).toHaveLength(1);
  expect(container.querySelectorAll(".activity-entry-header")).toHaveLength(8);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("says why an agent stopped or failed until it works again", () => {
  const settled = { busy: false, last_message_preview: "Running the tests" };
  const limit = "You've hit your limit · resets 8pm (UTC)";
  const closed = "Claude was closed or restarted while this agent was working.";
  const failed = child({
    ...settled,
    id: "failed",
    current_task_status: "failed",
    last_task_error: { code: "native_turn_error", message: limit },
  });
  const stopped = child({
    ...settled,
    id: "stopped",
    current_task_status: "cancelled",
    last_task_error: { code: "agent_stopped", message: closed },
  });
  agents([failed, stopped]);
  const { rerender } = render(panel());
  const rows = () =>
    within(screen.getByRole("list", { name: "Agents" }))
      .getAllByRole("listitem")
      .map((row) => [
        within(row).getByRole("status").textContent,
        row.querySelector(".resource-text > :last-child")?.textContent,
      ]);
  expect(rows()).toEqual([
    ["Failed", limit],
    ["Stopped", closed],
  ]);
  const resumed = { busy: true, current_task_status: "in_progress", last_task_error: null };
  agents([
    { ...failed, ...resumed },
    { ...stopped, ...resumed },
  ]);
  rerender(panel());
  expect(rows()).toEqual([
    ["Running", "Running the tests"],
    ["Running", "Running the tests"],
  ]);
});

it("keeps the selected shell action in place when inventory order reverses", () => {
  const shells = ["a", "b"].map((resource_id) => ({
    source: "registered_terminal" as const,
    resource_id,
    resource_url: `/v1/sessions/selected-chat/resources/shells/registered_terminal/${resource_id}`,
    command: resource_id,
    status: "running",
    can_open: true,
  }));
  const open = vi.fn();
  const view = render(panel({ shellResources: shells, onOpenTerminal: open }));
  fireEvent.click(screen.getByRole("button", { name: "Shells" }));
  const list = within(screen.getByRole("list", { name: "Shells" }));
  const first = list.getAllByRole("listitem")[0];
  view.rerender(
    panel({ shellResources: [shells[1], { ...shells[0], status: "idle" }], onOpenTerminal: open }),
  );
  expect(screen.getByRole("button", { name: "Shells" })).toHaveAttribute("aria-pressed", "true");
  expect(list.getAllByRole("listitem")[0]).toBe(first);
  fireEvent.click(within(first).getByRole("button", { name: "Open shell beside · a" }));
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ terminalId: "registered_terminal:a" }),
  );
});

// TRIUNE-FULL-AUDIT-55bf9e6496b831
it.skip("uses the shared header control for All, Agents and Shells", () => {
  agents([child()]);
  activity([entry()]);
  render(panel());
  const filter = screen.getByRole("group", { name: "Orchestration filter" });
  expect(filter).toHaveAttribute("data-slot", "segmented-control");
  expect(within(filter).getByRole("button", { name: "All" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  fireEvent.click(within(filter).getByRole("button", { name: "Shells" }));
  expect(screen.queryByRole("region", { name: "Agents" })).not.toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Shells" })).toBeVisible();
  fireEvent.click(within(filter).getByRole("button", { name: "Agents" }));
  expect(useSessionShellResources).toHaveBeenLastCalledWith("selected-chat", {
    enabled: false,
    subscribed: true,
  });
  expect(screen.getByRole("region", { name: "Agents" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "Shells" })).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-93ee69d6b52af7
it.skip("renders Markdown descriptions outside the opening button", async () => {
  agents([
    child({
      task_summary: "Inspect **dispatches** and `reports` with [context](https://x.test/c).",
    }),
  ]);
  const open = vi.fn();
  render(panel({ onOpenAgent: open }));
  const row = screen.getByRole("listitem");
  expect(within(row).getByText("dispatches")).toHaveClass("font-semibold");
  expect(within(row).getByText("reports").closest("code")).not.toBeNull();
  const link = within(row).getByRole("link", { name: "context" });
  expect(link.closest("button")).toBeNull();
  fireEvent.click(link);
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(within(row).getByRole("button", { name: "Open chat beside · James" }));
  expect(open).toHaveBeenCalledOnce();
});

// TRIUNE-FULL-AUDIT-9bb5d7e2e71a5b
it.skip("restores the selected category after retirement without sharing it with another view", () => {
  const first = render(panel({ viewId: "retirement-category" }));
  fireEvent.click(screen.getByRole("button", { name: "Shells" }));
  first.unmount();
  const restored = render(panel({ viewId: "retirement-category" }));
  expect(screen.getByRole("button", { name: "Shells" })).toHaveAttribute("aria-pressed", "true");
  restored.rerender(panel({ viewId: "separate-category" }));
  expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
});

// TRIUNE-FULL-AUDIT-b68489018ecef5
it.skip("opens the named child only through its navigation control", () => {
  const agent = child({ busy: false, current_task_status: "completed" });
  agents([agent]);
  const open = vi.fn();
  render(panel({ onOpenAgent: open }));
  fireEvent.click(screen.getByRole("button", { name: "Open chat beside · James" }));
  expect(screen.queryByRole("button", { name: "Open James" })).toBeNull();
  fireEvent.click(screen.getByRole("listitem").querySelector("[data-resource-row]")!);
  expect(open.mock.calls).toEqual([[agent]]);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("suspends hidden rows and restores the linked selection without consuming the request again", () => {
  agents([child({ busy: false, current_task_status: "completed" })]);
  const consume = vi.fn();
  const open = vi.fn();
  const props = {
    focusAgentId: "james",
    linkRequestId: "first",
    onConsumeLinkIntent: consume,
    onOpenAgent: open,
  };
  const view = render(panel(props));
  expect(consume).toHaveBeenCalledOnce();
  expect(screen.getByRole("listitem")).toHaveFocus();
  expect(screen.getByRole("button", { name: "Agents" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("listitem").querySelector("[data-resource-row]")).toHaveClass(
    "ring-ring",
  );
  view.rerender(panel({ ...props, active: false }));
  expect(screen.queryByRole("list", { name: "Agents" })).not.toBeInTheDocument();
  view.rerender(panel(props));
  expect(consume).toHaveBeenCalledOnce();
  expect(screen.getByRole("listitem").querySelector("[data-resource-row]")).toHaveClass(
    "ring-ring",
  );
  fireEvent.click(screen.getByRole("button", { name: "Shells" }));
  view.rerender(panel({ ...props, linkRequestId: "second" }));
  expect(consume).toHaveBeenCalledTimes(2);
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("keeps the user's new focus when a requested agent arrives late", () => {
  const consume = vi.fn();
  const props = { focusAgentId: "james", linkRequestId: "late", onConsumeLinkIntent: consume };
  agents([]);
  const view = render(panel(props));
  const filter = screen.getByRole("button", { name: "Agents" });
  filter.focus();
  expect(consume).not.toHaveBeenCalled();
  agents([child()]);
  view.rerender(panel(props));
  expect(consume).toHaveBeenCalledOnce();
  expect(filter).toHaveFocus();
});

// TRIUNE-FULL-AUDIT-d98e7e5418f856
it.skip("reports an out-of-history target honestly without inventing an agent record", () => {
  const consume = vi.fn();
  render(panel({ focusAgentId: "missing", onConsumeLinkIntent: consume }));
  expect(consume).not.toHaveBeenCalled();
  expect(screen.getByText("Requested agent is outside the loaded history.")).toBeVisible();
  expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-b34ee89b87f4e4
it.skip("gates activity queries by visibility and removes unrelated menu entries", () => {
  const view = render(panel());
  const menu = options();
  expect(menu.queryByRole("menuitemradio", { name: "Messages" })).toBeNull();
  expect(menu.queryByRole("menuitem", { name: "History coverage" })).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  view.rerender(panel({ active: false }));
  expect(query).toHaveBeenLastCalledWith("selected-chat", { enabled: false, subscribed: false });
  expect(useChildSessionTree).toHaveBeenLastCalledWith("root-chat", false, new Set(), undefined);
  view.rerender(panel());
  expect(query).toHaveBeenLastCalledWith("selected-chat", { enabled: true, subscribed: true });
});

// TRIUNE-FULL-AUDIT-05b302dc4b12f6
it.skip.each(["running", "idle", "exited", "unknown", "disconnected"] as const)(
  "opens %s shell records through the tab callback with captured output and ownership",
  (state) => {
    const record = entry({
      state,
      output: "Saved output",
      owner_kind: "workspace",
      owner_id: "workspace",
      workspace_id: "workspace",
    });
    activity([record]);
    const open = vi.fn();
    render(panel({ onOpenTerminal: open }));
    fireEvent.click(screen.getByRole("button", { name: "Open shell beside · bash" }));
    expect(open).toHaveBeenCalledWith({
      sessionId: "origin-chat",
      terminalId: "terminal_bash_a",
      workspaceId: "workspace",
      retainedOnly: true,
      activity: {
        id: JSON.stringify(["origin-chat", "shell"]),
        name: "bash",
        state,
        entries: [record],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open shell beside · bash" }));
    expect(open).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  },
);

// TRIUNE-FULL-AUDIT-ab87c0ceb15663
it.skip("keeps finished commands with unknown shell identity out of the shell list", () => {
  const command = entry({
    id: "bare",
    kind: "command",
    terminal_id: null,
    name: "pnpm test",
    state: "exited",
    output: "Tests passed",
  });
  activity([command]);
  render(panel());
  expect(within(screen.getByRole("list", { name: "Shells" })).queryByRole("listitem")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Expand activity · Commands without a recorded shell" }),
  );
  const commandRow = screen.getByRole("button", { name: "pnpm test" });
  expect(commandRow).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Tests passed")).toBeNull();
  fireEvent.click(commandRow);
  const details = within(screen.getByTestId("shell-tool-terminal"));
  expect(details.getByText("Input")).toBeVisible();
  expect(details.getByText("Output")).toBeVisible();
  expect(details.getByText("Tests passed")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Stop/ })).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-966c0be1cca152
it.skip("assigns commands by launch time and keeps reused terminal IDs isolated by session", () => {
  const old = entry({
    id: "old",
    name: "old command",
    state: "exited",
    started_at: 100,
    ended_at: 200,
  });
  const recent = entry({ id: "recent", started_at: 300 });
  const oldCommand = entry({
    id: "old-command",
    kind: "command",
    name: "old command",
    state: "exited",
    started_at: 150,
    turn_id: "first-turn",
    output: "old launch output",
  });
  const newCommand = entry({
    id: "new-command",
    kind: "command",
    name: "new command",
    started_at: 350,
    turn_id: "first-turn",
    output: "new launch output",
  });
  const other = entry({ id: "other", session_id: "another-chat", name: "other bash" });
  const nextTurn = entry({
    id: "next-turn-command",
    kind: "command",
    name: "next turn command",
    started_at: 340,
    turn_id: "second-turn",
    output: "same launch next turn",
  });
  activity([old, recent, oldCommand, newCommand, nextTurn, other]);
  const open = vi.fn();
  render(panel({ onOpenTerminal: open }));
  expect(
    within(screen.getByRole("list", { name: "Shells" })).getAllByRole("listitem")[0],
  ).toHaveTextContent("new command");
  fireEvent.click(screen.getByRole("button", { name: "Expand activity · new command" }));
  expect(screen.getByRole("button", { name: "next turn command" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  fireEvent.click(screen.getByRole("button", { name: "next turn command" }));
  expect(screen.getByText("same launch next turn")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "new command" }));
  const outputBoxes = [...document.querySelectorAll('[data-tool-section="output"]')];
  expect(outputBoxes.map((box) => box.textContent)).toEqual([
    expect.stringContaining("new launch output"),
    expect.stringContaining("same launch next turn"),
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Open shell beside · old command" }));
  expect(open).toHaveBeenLastCalledWith(
    expect.objectContaining({ activity: expect.objectContaining({ entries: [old, oldCommand] }) }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Open shell beside · new command" }));
  expect(open).toHaveBeenLastCalledWith(
    expect.objectContaining({
      activity: expect.objectContaining({ entries: [recent, newCommand, nextTurn] }),
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Open shell beside · other bash" }));
  expect(open).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sessionId: "another-chat",
      activity: expect.objectContaining({ entries: [other] }),
    }),
  );
});

// TRIUNE-FULL-AUDIT-39a2e6afd67522
it.skip("keeps internal capture diagnostics out of the view and menu", () => {
  activity([], {
    data: {
      data: [],
      warning: "Exit timestamps are unavailable.",
      coverage: {
        terminals: "available",
        history: "partial",
        output: "bounded",
        non_tty_commands: "recorded",
        native_vendor_shells: "unavailable",
        max_entries: 128,
        max_output_bytes: 8192,
      },
    },
  });
  render(panel());
  expect(screen.queryByText("Exit timestamps are unavailable.")).toBeNull();
  expect(screen.queryByText("History incomplete")).not.toBeInTheDocument();
  expect(options().queryByRole("menuitem", { name: "History coverage" })).toBeNull();
  expect(screen.queryByRole("region", { name: "History coverage" })).toBeNull();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-9a0b1e73895213
it.skip("keeps graph navigation as an explicit option", async () => {
  render(panel());
  choose("Graph view");
  expect(await screen.findByText("Graph for root-chat")).toBeVisible();
  choose("List view");
  expect(screen.getByRole("list", { name: "Agents" })).toBeVisible();
});

// TRIUNE-FULL-AUDIT-24bbf55abb5790
it.skip("stops only capability-approved running agents and keeps failures visible", async () => {
  const running = child();
  agents([
    running,
    child({ id: "done", tool: "Done agent", busy: false, current_task_status: "completed" }),
  ]);
  const open = vi.fn();
  const stop = vi.fn().mockRejectedValue(new Error("Native stop unavailable"));
  const view = render(panel({ onOpenAgent: open, onStopAgent: stop }));
  expect(screen.queryByRole("button", { name: "Stop actions for James" })).not.toBeInTheDocument();
  view.rerender(panel({ onOpenAgent: open, onStopAgent: stop, canStopAgent: () => true }));
  expect(
    screen.queryByRole("button", { name: "Stop actions for Done agent" }),
  ).not.toBeInTheDocument();
  stopByMouse("James");
  await waitFor(() =>
    expect(getNotificationSnapshot().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Could not stop agent",
          description: "Refresh agent controls and try again.",
        }),
      ]),
    ),
  );
  expect(toast.error).not.toHaveBeenCalled();
  expect(document.body).not.toHaveTextContent("Native stop unavailable");
  expect(stop).toHaveBeenCalledWith(running);
  expect(open).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-bfa827445d3d89
it.skip("stops the captured registered launch through the live service without opening a tab", async () => {
  const resourceUrl = "/v1/sessions/selected-chat/resources/shells/registered_terminal/launch-one";
  vi.mocked(useSessionShellResources).mockReturnValue({
    data: {
      data: [
        {
          source: "registered_terminal",
          resource_id: "launch-one",
          terminal_id: "slot-reused",
          status: "running",
          command: "same command",
          can_stop: true,
          resource_url: resourceUrl,
          stop_url: `${resourceUrl}/stop`,
          stop_method: "POST",
        },
      ],
    },
    error: null,
  } as ReturnType<typeof useSessionShellResources>);
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(null, { status: 204 }));
  const open = vi.fn();
  render(panel({ onOpenTerminal: open }));
  stopByMouse("same command");
  await waitFor(() =>
    expect(authenticatedFetch).toHaveBeenCalledWith(`${resourceUrl}/stop`, { method: "POST" }),
  );
  expect(open).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-05b922ef8c2dca
it.skip("marks only the affected aside in the parent rail while preserving its confirmed outcome", () => {
  const aside = child({
    id: "aside",
    tool: "Side chat",
    labels: {
      "omnigent.wrapper": "codex-native-ui-subagent",
      "omnigent.codex_native.side_chat_terminal_only": "1",
    },
    last_message_preview: "Captured reply before the gap",
  });
  const sibling = child({
    id: "sibling",
    tool: "Other aside",
    labels: { "omnigent.wrapper": "codex-native-ui-subagent" },
  });
  agents([aside, sibling]);
  const view = render(panel());
  const terminalOnly = screen.getByRole("status", { name: "Terminal only" });
  expect(terminalOnly).toBeVisible();
  expect(within(terminalOnly).queryByTestId("running-dot")).not.toBeInTheDocument();
  expect(screen.getByText("Captured reply before the gap")).toBeVisible();
  expect(
    within(screen.getByRole("status", { name: "Running" })).getByTestId("running-dot"),
  ).toBeVisible();
  expect(useNativeChildCapabilities).toHaveBeenCalledWith("aside", true);

  agents([{ ...aside, current_task_status: "completed" }, sibling]);
  view.rerender(panel());
  const completed = screen.getByRole("status", { name: "Terminal only · Completed" });
  expect(completed).toBeVisible();
  expect(within(completed).queryByTestId("running-dot")).not.toBeInTheDocument();

  agents([
    { ...aside, last_task_error: { code: "model_error", message: "Confirmed failure" } },
    sibling,
  ]);
  view.rerender(panel());
  expect(
    screen.getByRole("status", { name: "Terminal only · Failed" }),
  ).toHaveAccessibleDescription("Confirmed failure");
});

// TRIUNE-FULL-AUDIT-d770b6dfbfcc96
it.skip("queries controls only for running native children and requires an affirmative current capability", async () => {
  const native = child({ labels: { "omnigent.wrapper": "codex-native-ui-subagent" } });
  const settled = child({
    id: "settled",
    tool: "Settled",
    labels: { "omnigent.wrapper": "claude-code-native-ui-subagent" },
    busy: false,
    current_task_status: "completed",
  });
  const managed = child({ id: "managed", tool: "Managed" });
  agents([native, settled, managed]);
  const stop = vi.fn().mockResolvedValue(undefined);
  const props = { onStopAgent: stop, canStopAgent: () => true };
  const view = render(panel(props));
  expect(useNativeChildCapabilities).toHaveBeenLastCalledWith("james", true);
  expect(vi.mocked(useNativeChildCapabilities).mock.calls.every(([id]) => id === "james")).toBe(
    true,
  );
  expect(screen.queryByRole("button", { name: "Stop actions for James" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Stop actions for Managed" })).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Stop actions for Settled" }),
  ).not.toBeInTheDocument();
  vi.mocked(useNativeChildCapabilities).mockReturnValue({
    data: { version: 1, state: "running", can_reply: false, can_steer: false, can_stop: true },
    error: null,
  } as ReturnType<typeof useNativeChildCapabilities>);
  view.rerender(panel(props));
  stopByMouse("James");
  await waitFor(() => expect(stop).toHaveBeenCalledWith(native));
  vi.mocked(useNativeChildCapabilities).mockClear();
  view.rerender(panel({ ...props, active: false }));
  expect(useNativeChildCapabilities).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Stop actions for James" })).not.toBeInTheDocument();
  vi.mocked(useNativeChildCapabilities).mockReturnValue({
    data: { can_stop: true },
    error: new Error("Capability refresh failed"),
  } as ReturnType<typeof useNativeChildCapabilities>);
  view.rerender(panel(props));
  expect(screen.queryByRole("button", { name: "Stop actions for James" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open chat beside · James" })).toBeVisible();
});

// TRIUNE-FULL-AUDIT-6453f9975528eb
it.skip("focuses a native shell once per link request and preserves the selected source", () => {
  const consume = vi.fn();
  const shellResources = [
    {
      source: "codex_native" as const,
      resource_id: "item-a",
      command: "echo exact-command",
      output_preview: "saved output",
      status: "completed",
    },
  ];
  const props = {
    shellResources,
    focusShellId: "codex_native:item-a",
    linkRequestId: "first",
    onConsumeLinkIntent: consume,
  };
  const view = render(panel(props));
  expect(screen.getByRole("button", { name: "Shells", pressed: true })).toBeVisible();
  expect(screen.getByRole("button", { name: "echo exact-command" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  expect(consume).toHaveBeenCalledOnce();
  view.rerender(panel(props));
  expect(consume).toHaveBeenCalledOnce();
  view.rerender(panel({ ...props, linkRequestId: "second" }));
  expect(consume).toHaveBeenCalledTimes(2);
  expect(query).toHaveBeenLastCalledWith("selected-chat", { enabled: true, subscribed: true });
});

// TRIUNE-FULL-AUDIT-4b600a0e433b86
it.skip("shares agent navigation controls and targets the originating Orchestration", () => {
  agents([child()]);
  const openView = vi.fn();
  const openAgent = vi.fn();
  render(
    <WorkbenchProvider value={{ openView, openConversation: vi.fn() }}>
      {panel({ onOpenAgent: openAgent })}
    </WorkbenchProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Open chat beside · James" }));
  expect(openAgent).toHaveBeenCalledWith(expect.objectContaining({ id: "james" }));
  expect(openView).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Show James in Orchestration" })).toBeNull();
});

// TRIUNE-FULL-AUDIT-c1ecdafa68686b
it.skip("deduplicates service and ledger launches by identity and keeps identical commands separate", () => {
  activity([
    entry({ id: "launch-one", session_id: "selected-chat", name: "shell one" }),
    entry({ id: "launch-two", session_id: "selected-chat", name: "shell two" }),
  ]);
  vi.mocked(useSessionShellResources).mockReturnValue({
    data: {
      data: ["launch-one", "launch-two"].map((resource_id) => ({
        source: "registered_terminal",
        session_id: "selected-chat",
        resource_id,
        terminal_id: "reused-slot",
        command: "same command",
        status: "running",
        can_open: true,
        resource_url: `/v1/sessions/selected-chat/resources/shells/registered_terminal/${resource_id}`,
      })),
    },
    error: null,
  } as ReturnType<typeof useSessionShellResources>);
  const open = vi.fn();
  render(panel({ onOpenTerminal: open }));
  const rows = within(screen.getByRole("list", { name: "Shells" })).getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  fireEvent.click(
    within(rows[1]).getByRole("button", { name: "Open shell beside · same command" }),
  );
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "selected-chat",
      terminalId: "registered_terminal:launch-two",
      shellResource: expect.objectContaining({
        resource_id: "launch-two",
        terminal_id: "reused-slot",
      }),
      retainedOnly: true,
    }),
  );
  expect(useSessionShellResources).toHaveBeenLastCalledWith("selected-chat", {
    enabled: true,
    subscribed: true,
  });
});

// TRIUNE-FULL-AUDIT-0c8e2910c7a434
it.skip("deduplicates native executions by a known activity alias and retains an unmapped equal command", () => {
  activity([
    entry({
      id: "command_known_one",
      kind: "command",
      state: "exited",
      terminal_id: null,
      session_id: "selected-chat",
      name: "same command",
    }),
    entry({
      id: "command_known_two",
      kind: "command",
      state: "exited",
      terminal_id: null,
      session_id: "selected-chat",
      name: "same command",
    }),
    entry({
      id: "command_unmapped",
      kind: "command",
      state: "exited",
      terminal_id: null,
      session_id: "selected-chat",
      name: "same command",
    }),
  ]);
  vi.mocked(useSessionShellResources).mockReturnValue({
    data: {
      data: ["one", "two"].map((id) => ({
        source: "codex_native",
        resource_id: id,
        activity_id: `command_known_${id}`,
        command: "same command",
        status: "completed",
      })),
    },
    error: null,
  } as ReturnType<typeof useSessionShellResources>);
  render(panel());
  const commands = within(screen.getByRole("list", { name: "Commands" }));
  expect(commands.getByText("3 recorded")).toBeVisible();
  expect(commands.queryByText("same command")).toBeNull();
  fireEvent.click(
    commands.getByRole("button", { name: "Expand activity · Commands without a recorded shell" }),
  );
  expect(commands.getAllByText("same command")).toHaveLength(3);
});

// TRIUNE-FULL-AUDIT-1d94792c2d73ac
it.skip.each([
  ["exited", 0, "Completed"],
  ["exited", 2, "Failed"],
  ["exited", undefined, "Ended"],
  ["disconnected", undefined, "Disconnected"],
] as const)("uses shared shell outcomes for legacy %s / %s", (state, exit_status, label) => {
  activity([entry({ state, exit_status })]);
  render(panel());
  expect(
    within(screen.getByRole("list", { name: "Shells" })).getByRole("status", { name: label }),
  ).toBeVisible();
});

// TRIUNE-FULL-AUDIT-94d3079778d01c
it.skip.each([
  ["stopped", -1, "Stopped"],
  ["completed", undefined, "Ended"],
  ["completed", 0, "Completed"],
  ["completed", 1, "Failed"],
  ["declined", undefined, "Declined"],
  ["killed", undefined, "Ended"],
] as const)(
  "uses shared shell outcomes and never offers Stop for %s / %s",
  (status, exit_code, label) => {
    render(
      panel({
        shellResources: [
          {
            source: "codex_native",
            resource_id: "one",
            command: "Retained command",
            status,
            exit_code,
            can_stop: true,
          },
        ],
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Expand activity · Commands without a recorded shell" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retained command" }));
    expect(screen.getByRole("status", { name: label })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Stop actions for Retained command" })).toBeNull();
  },
);

it("deduplicates safe shell notices per source, preserves rows and retires Refresh when hidden", async () => {
  const refresh = vi.fn();
  const observation = {
    data: {
      data: [
        {
          source: "codex_native",
          resource_id: "one",
          command: "Retained shell",
          status: "disconnected",
        },
      ],
      warning: "runner_token_secret",
    },
    error: null,
    refetch: refresh,
  } as unknown as ReturnType<typeof useSessionShellResources>;
  vi.mocked(useSessionShellResources).mockReturnValue(observation);
  const view = render(panel());
  const notice = () =>
    getNotificationSnapshot().entries.find(
      (noticeEntry) => String(noticeEntry.id).startsWith("activity-shells:") && noticeEntry.visible,
    );
  expect(notice()).toMatchObject({
    title: "Shell runtime offline",
    action: expect.objectContaining({ label: "Refresh" }),
  });
  const id = notice()!.id;
  expect(screen.getByText("Retained shell")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.body).not.toHaveTextContent("runner_token_secret");
  view.rerender(panel());
  expect(
    getNotificationSnapshot().entries.filter((noticeEntry) => noticeEntry.id === id),
  ).toHaveLength(1);
  const action = notice()!.action as Notifications.Action;
  action.onClick({} as Parameters<typeof action.onClick>[0]);
  expect(refresh).toHaveBeenCalledOnce();
  vi.mocked(useSessionShellResources).mockReturnValue({
    ...observation,
    error: new Error("runner_token_secret"),
  } as ReturnType<typeof useSessionShellResources>);
  view.rerender(panel());
  expect(notice()).toMatchObject({
    id,
    title: "Shell controls unavailable",
    description: "Could not refresh shell history. Try again.",
  });
  expect(JSON.stringify(notice())).not.toContain("runner_token_secret");
  view.rerender(panel({ active: false }));
  expect(
    getNotificationSnapshot().entries.find((noticeEntry) => noticeEntry.id === id),
  ).toMatchObject({
    visible: false,
    action: undefined,
  });
});

// TRIUNE-FULL-AUDIT-7c6c7e1016bea8
it.skip("retains genuine navigation hrefs and leaves modified clicks to the browser", () => {
  const open = vi.fn();
  const orchestration = vi.fn();
  render(
    <MemoryRouter>
      <ActivityNavigation
        name="Exact chat"
        openHref="/c/captured%2Fchat"
        orchestrationHref="/c/parent?panel=activity&focusAgentId=child"
        onOpen={open}
        onOrchestration={orchestration}
      />
    </MemoryRouter>,
  );
  const chat = screen.getByRole("link", { name: "Open chat beside · Exact chat" });
  const activityLink = screen.getByRole("link", { name: "Show Exact chat in Orchestration" });
  expect(chat).toHaveAttribute("href", "/c/captured%2Fchat");
  expect(activityLink).toHaveAttribute("href", "/c/parent?panel=activity&focusAgentId=child");
  for (const modifier of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) {
    fireEvent.click(chat, { [modifier]: true });
    fireEvent.click(activityLink, { [modifier]: true });
  }
  expect(open).not.toHaveBeenCalled();
  expect(orchestration).not.toHaveBeenCalled();
  fireEvent.click(chat);
  fireEvent.click(activityLink);
  expect(open).toHaveBeenCalledOnce();
  expect(orchestration).toHaveBeenCalledOnce();
});
