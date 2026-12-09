import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotificationBell } from "@/components/NotificationCenter";
import { TooltipProvider } from "@/components/ui/tooltip";
import type * as Host from "@/lib/host";
import { getNotificationSnapshot, hideNotification, toast } from "@/lib/notifications";
import type { ChildSessionInfo } from "./useChildSessions";
import { useFailedAgentNotifications } from "./useFailedAgentNotifications";

const auth = vi.hoisted(() => ({
  viewer: null as string | null,
  server: null as string | null,
  listeners: new Set<() => void>(),
}));

vi.mock("@/lib/identity", () => ({
  getCurrentUserId: () => auth.viewer,
  isLoginRedirectPending: () => false,
  subscribeIdentity: (listener: () => void) => {
    auth.listeners.add(listener);
    return () => auth.listeners.delete(listener);
  },
}));

vi.mock("@/lib/host", async (importOriginal) => ({
  ...(await importOriginal<typeof Host>()),
  getOmnigentServerIdentity: () => auth.server,
}));

let testNumber = 0;
const entries = () => getNotificationSnapshot().entries;

function failedChild(overrides: Partial<ChildSessionInfo> = {}): ChildSessionInfo {
  return {
    id: "child",
    title: null,
    task_summary: "Check background jobs",
    agent_name: "Worker",
    tool: null,
    session_name: null,
    current_task_status: "failed",
    last_task_error: { code: "task_failed", message: "Runner rejected the task" },
    busy: false,
    last_message_preview: null,
    pending_elicitations_count: 0,
    failure_dispatch_id: "dispatch",
    failure_report_confirmed: true,
    ...overrides,
  };
}

function Router({ children }: { children: ReactNode }) {
  return (
    <StrictMode>
      <MemoryRouter>{children}</MemoryRouter>
    </StrictMode>
  );
}

function changeScope(viewer: string | null, server = auth.server) {
  act(() => {
    auth.viewer = viewer;
    auth.server = server;
    for (const listener of auth.listeners) listener();
  });
}

beforeEach(() => {
  auth.viewer = `viewer-${++testNumber}`;
  auth.server = "server";
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  toast.dismiss();
  vi.restoreAllMocks();
});

it("publishes only available task failures with a dispatch identity", () => {
  const child = failedChild();
  const view = renderHook(
    ({ parentId, children }) => useFailedAgentNotifications(parentId, children),
    {
      initialProps: { parentId: null as string | null, children: [child] },
      wrapper: Router,
    },
  );
  expect(entries()).toHaveLength(0);
  view.rerender({
    parentId: "parent",
    children: [
      { ...child, failure_dispatch_id: undefined },
      { ...child, statusUnavailable: true },
      { ...child, current_task_status: "running" },
      { ...child, last_task_error: { code: "runner_disconnected", message: "Offline" } },
    ],
  });
  expect(entries()).toHaveLength(0);
  view.rerender({ parentId: "parent", children: [child] });
  expect(entries()).toMatchObject([
    {
      title: "Worker failed",
      description: "Check background jobs · Runner rejected the task",
      action: { label: "Open chat" },
      type: "error",
    },
  ]);
});

it("publishes a queued failure report immediately and does not repeat it on confirmation", () => {
  const child = failedChild({ failure_report_confirmed: false });
  const view = renderHook(({ children }) => useFailedAgentNotifications("parent", children), {
    initialProps: { children: [child] },
    wrapper: Router,
  });
  expect(entries()).toHaveLength(1);
  const id = entries()[0].id;
  act(() => hideNotification(id));

  view.rerender({ children: [{ ...child, failure_report_confirmed: true }] });
  expect(entries()).toMatchObject([{ id, visible: false }]);
});

it("deduplicates StrictMode, refreshes and remounts while keeping distinct dispatches in history", () => {
  const child = failedChild();
  const view = renderHook(({ children }) => useFailedAgentNotifications("parent", children), {
    initialProps: { children: [child] },
    wrapper: Router,
  });
  expect(entries()).toHaveLength(1);
  const id = entries()[0].id;
  act(() => hideNotification(id));
  view.rerender({ children: [{ ...child }] });
  view.rerender({ children: [] });
  view.unmount();

  renderHook(
    () =>
      useFailedAgentNotifications("parent", [
        child,
        { ...child, failure_dispatch_id: "retry" },
        { ...child, id: "another-child" },
      ]),
    { wrapper: Router },
  );
  renderHook(() => useFailedAgentNotifications("another-parent", [child]), { wrapper: Router });
  expect(entries()).toHaveLength(4);
  expect(entries()[0]).toMatchObject({ id, visible: false });
  expect(new Set(entries().map((entry) => entry.id)).size).toBe(4);
});

it("honors a persisted marker when the feed and hook start empty", () => {
  const dispatchKey = JSON.stringify(["parent", "child", "dispatch"]);
  const scopeKey = JSON.stringify([auth.server, "", auth.viewer]);
  localStorage.setItem(`triune:failed-agent:v1:${scopeKey}:${dispatchKey}`, "1");

  renderHook(() => useFailedAgentNotifications("parent", [failedChild()]), { wrapper: Router });
  expect(entries()).toHaveLength(0);
});

it("retains Open chat in history after the shelf unmounts", async () => {
  function Shelf() {
    useFailedAgentNotifications("parent", [failedChild({ id: "child/one" })]);
    return null;
  }

  function Location() {
    return <output>{useLocation().pathname}</output>;
  }

  function App({ showShelf }: { showShelf: boolean }) {
    return (
      <Router>
        <TooltipProvider>
          {showShelf && <Shelf />}
          <Location />
          <NotificationBell />
        </TooltipProvider>
      </Router>
    );
  }

  const view = render(<App showShelf />);
  act(() => hideNotification(entries()[0].id));
  view.rerender(<App showShelf={false} />);
  fireEvent.click(screen.getByRole("button", { name: "Notifications" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open chat" })));
  expect(screen.getByText("/c/child%2Fone")).toBeInTheDocument();
  expect(entries()).toMatchObject([{ title: "Worker failed", visible: false }]);
});

it("requires a viewer and server, drops old-scope history and skips retained rows after a switch", () => {
  const viewer = auth.viewer!;
  auth.viewer = null;
  auth.server = null;
  const child = failedChild();
  const view = renderHook(({ children }) => useFailedAgentNotifications("parent", children), {
    initialProps: { children: [child] },
    wrapper: Router,
  });
  expect(entries()).toHaveLength(0);
  changeScope(viewer);
  expect(entries()).toHaveLength(0);
  changeScope(viewer, "first");
  const originalId = entries()[0].id;
  act(() => toast("Unrelated notification"));

  changeScope(viewer, "second");
  expect(entries()).toMatchObject([{ title: "Unrelated notification" }]);
  view.rerender({ children: [{ ...child }] });
  const serverId = entries()[1].id;
  expect(serverId).not.toBe(originalId);

  changeScope("another-viewer");
  expect(entries()).toMatchObject([{ title: "Unrelated notification" }]);
  view.rerender({ children: [{ ...child }] });
  expect(entries()[1].id).not.toBe(serverId);
  view.unmount();
  changeScope(null);
  expect(entries()).toMatchObject([{ title: "Unrelated notification" }]);
});
