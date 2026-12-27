// Modified for Triune.
import { act, cleanup, fireEvent, render as renderComponent, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useSessionShellResources } from "@/hooks/useSessionShellResources";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatStore } from "@/store/chatStore";
import type { BackgroundTaskInfo } from "@/lib/types";
import { WorkbenchProvider } from "@/workbench/WorkbenchContext";
import { authenticatedFetch } from "@/lib/identity";
import { getNotificationSnapshot, toast } from "@/lib/notifications";
import type * as IdentityModule from "@/lib/identity";
import type * as ShellResourcesModule from "@/hooks/useSessionShellResources";
import { BackgroundTaskIndicator } from "./BackgroundTaskIndicator";

vi.mock("@/lib/identity", async (original) => ({
  ...(await original<typeof IdentityModule>()),
  authenticatedFetch: vi.fn(),
}));

vi.mock("@/hooks/useSessionShellResources", async (original) => ({
  ...(await original<typeof ShellResourcesModule>()),
  useSessionShellResources: vi.fn(),
}));

const shellQuery = vi.mocked(useSessionShellResources);
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
function render(node: ReactNode) {
  return renderComponent(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}
function liveShells(data: BackgroundTaskInfo[] = [], error: Error | null = null) {
  shellQuery.mockReturnValue({ data: { data }, error } as ReturnType<
    typeof useSessionShellResources
  >);
}

function setBackground(
  count: number,
  tasks: BackgroundTaskInfo[] = [],
  conversationId: string | null = "conv-1",
) {
  useChatStore.setState({
    backgroundTaskCount: count,
    backgroundTasks: tasks,
    conversationId,
  });
}

function badge(name: string | RegExp = /background tasks? still running/) {
  return screen.getByRole("button", { name });
}

// Radix attaches its outside-press listener and runs its close-time focus
// restore inside a setTimeout(0) — flush one macrotask so tests observe both.
const flushRadix = () =>
  act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });

beforeEach(() => {
  toast.dismiss();
  shellQuery.mockReturnValue({ data: undefined, error: null } as ReturnType<
    typeof useSessionShellResources
  >);
  setBackground(0, [], null);
});

afterEach(() => {
  setBackground(0, [], null);
  cleanup();
  toast.dismiss();
  client.clear();
  vi.clearAllMocks();
});

describe("BackgroundTaskIndicator", () => {
  // TRIUNE-FULL-AUDIT-b6419b898aacde
  it.skip("renders nothing for an explicit zero count, even with leftover task detail", () => {
    // WHY: the count is authoritative — zero means no badge.
    setBackground(0, [{ description: "stale detail" }]);
    const { container } = render(<BackgroundTaskIndicator />);
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-63e2ee0076804a
  it.skip("shows the count on the badge with a singular accessible name", () => {
    setBackground(1, [{ description: "Only task" }]);
    render(<BackgroundTaskIndicator />);
    expect(badge("1 background task still running")).toHaveTextContent("1");
    expect(badge()).toHaveClass(
      "gap-1",
      "px-1",
      "md:px-2",
      "font-normal",
      "tabular-nums",
      "text-muted-foreground",
    );
    expect(badge().querySelector("svg")).toHaveAttribute("stroke-width", "1.5");
  });

  // TRIUNE-FULL-AUDIT-2b694de23ebef8
  it.skip("shows the count on the badge with a plural accessible name", () => {
    setBackground(2, [{ description: "One" }, { description: "Two" }]);
    render(<BackgroundTaskIndicator />);
    expect(badge("2 background tasks still running")).toHaveTextContent("2");
  });

  // TRIUNE-FULL-AUDIT-4c7e9ac689ac38
  it.skip("toggles the popover on click and lists tasks in reported order", () => {
    setBackground(2, [{ description: "First task" }, { description: "Second task" }]);
    render(<BackgroundTaskIndicator />);
    const trigger = badge("2 background tasks still running");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list")).toBeNull();

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const items = screen.getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("First task");
    expect(items[1]).toHaveTextContent("Second task");
    expect(screen.getAllByRole("status", { name: "Unknown" })).toHaveLength(2);
    expect(screen.queryByRole("status", { name: "Running" })).toBeNull();

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-2aed2e15165461
  it.skip("closes on Escape and restores focus to the trigger", async () => {
    setBackground(1, [{ description: "One" }]);
    render(<BackgroundTaskIndicator />);
    const trigger = badge("1 background task still running");
    fireEvent.click(trigger);
    expect(screen.getByRole("list")).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("list")).toBeNull();
    await flushRadix();
    expect(document.activeElement).toBe(trigger);
  });

  // TRIUNE-FULL-AUDIT-9eb861a578dbe0
  it.skip("does not open on hover", async () => {
    const user = userEvent.setup();
    setBackground(1, [{ description: "Watch PR checks" }]);
    render(<BackgroundTaskIndicator />);

    await user.hover(badge());

    expect(badge()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-eb2d0b3b247ce0
  it.skip("delivers an outside button click once and leaves focus on that button", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    setBackground(1, [{ description: "Watch PR checks" }]);
    render(
      <>
        <BackgroundTaskIndicator />
        <button type="button" onClick={onClick}>
          Other control
        </button>
      </>,
    );
    await user.click(badge());
    expect(screen.getByRole("dialog")).toBeVisible();

    const other = screen.getByRole("button", { name: "Other control" });
    await user.click(other);
    await flushRadix();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(other).toHaveFocus();
  });

  // TRIUNE-FULL-AUDIT-c2f00aa8a3f6e4
  it.skip("closes on outside pointer interaction", async () => {
    setBackground(1, [{ description: "One" }]);
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("1 background task still running"));
    expect(screen.getByRole("list")).toBeInTheDocument();

    await flushRadix(); // Radix attaches the outside-press listener a tick late
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body); // a full press: dismiss is deferred to click
    expect(screen.queryByRole("list")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-104360e9fad873
  it.skip("closes without stealing focus when the count drops to zero while open", async () => {
    setBackground(1, [{ description: "One" }]);
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("1 background task still running"));
    expect(screen.getByRole("list")).toBeInTheDocument();

    act(() => setBackground(0, []));
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByRole("button", { name: /background task/ })).toBeNull();
    // Nothing may force focus anywhere — the composer keeps what it had.
    await flushRadix();
    expect(document.activeElement).toBe(document.body);
  });

  // TRIUNE-FULL-AUDIT-43c0f3d39e994a
  it.skip("resets the open state when the conversation changes", () => {
    setBackground(2, [{ description: "One" }, { description: "Two" }], "conv-1");
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("2 background tasks still running"));
    expect(screen.getByRole("list")).toBeInTheDocument();

    act(() => setBackground(2, [{ description: "One" }, { description: "Two" }], "conv-2"));
    expect(screen.queryByRole("list")).toBeNull();
    expect(badge("2 background tasks still running")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-5ae993d2ef1e15
  it.skip("does not send focus to the new session's trigger when a switch closes the panel", async () => {
    // WHY: the switch-close goes through the store effect, not a user gesture;
    // with focus still inside the panel, Radix's default close-autofocus would
    // yank it to the NEW session's trigger (Sol P1). Focus must drop neutrally.
    setBackground(2, [{ description: "One" }, { description: "Two" }], "conv-old");
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("2 background tasks still running"));
    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);

    act(() => setBackground(1, [{ description: "New session task" }], "conv-new"));
    await flushRadix();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(badge("1 background task still running")).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);
  });

  // TRIUNE-FULL-AUDIT-222f41031424fd
  it.skip("keeps external focus untouched when a session switch closes the panel", async () => {
    // WHY: a user who already moved on (composer, navigation) must not feel
    // the close at all — the guard only suppresses the trigger yank.
    setBackground(2, [{ description: "One" }, { description: "Two" }], "conv-old");
    render(
      <>
        <BackgroundTaskIndicator />
        <textarea data-testid="composer" />
      </>,
    );
    fireEvent.click(badge("2 background tasks still running"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    screen.getByTestId("composer").focus();
    act(() => setBackground(1, [{ description: "New session task" }], "conv-new"));
    await flushRadix();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("composer")).toHaveFocus();
    expect(badge("1 background task still running")).not.toHaveFocus();
  });

  // TRIUNE-FULL-AUDIT-3caef9695c0e92
  it.skip("restores focus normally after a session-switch close (no stale guard)", async () => {
    // WHY: the close-reason guard is consumed by the switch close and cleared
    // on the next open — an ordinary Escape afterwards must still restore the
    // trigger.
    setBackground(2, [{ description: "One" }, { description: "Two" }], "conv-old");
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("2 background tasks still running"));
    act(() => setBackground(1, [{ description: "New" }], "conv-new"));
    await flushRadix();

    const newTrigger = badge("1 background task still running");
    fireEvent.click(newTrigger);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.keyboard("{Escape}");
    await flushRadix();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(newTrigger).toHaveFocus();
  });

  // TRIUNE-FULL-AUDIT-ff5646df103700
  it.skip("shows the actual command first and the last captured output second", () => {
    setBackground(3, [
      { description: "Wait for CI", command: "gh run watch", output_preview: "checks passed" },
      { description: "Named shell" },
      {},
    ]);
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge());
    expect(screen.getByText("gh run watch")).toBeInTheDocument();
    expect(screen.getByText("checks passed")).toBeInTheDocument();
    expect(screen.queryByText("Wait for CI")).toBeNull();
    expect(screen.getByText("Named shell")).toBeInTheDocument();
    expect(screen.getByText("Background task")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-dcf071f5227189
  it.skip("keeps the count authoritative when detail rows are partial", () => {
    setBackground(3, [{ description: "Only known task" }]);
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("3 background tasks still running"));

    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText(/2 more/)).toBeInTheDocument();
    expect(screen.getByText(/details unavailable/i)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-5b91809eda5c5f
  it.skip("clamps detail rows to the authoritative count when the list overshoots", () => {
    // WHY: the count is authoritative in BOTH directions — a stale detail
    // list longer than the count must not render extra rows.
    setBackground(2, [{ description: "A" }, { description: "B" }, { description: "C" }]);
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("2 background tasks still running"));

    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("A")).toBeInTheDocument();
    expect(screen.getByText("B")).toBeInTheDocument();
    expect(screen.queryByText("C")).toBeNull();
    expect(screen.queryByText(/details unavailable/i)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-fb29b396ea93be
  it.skip("opens a simple unavailable-details panel for count-only data", () => {
    setBackground(2, []);
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("2 background tasks still running"));

    // The count stays visible in the panel, not just on the badge.
    expect(screen.getByText(/2 background tasks still running/)).toBeInTheDocument();
    expect(screen.getByText(/details unavailable/i)).toBeInTheDocument();
    expect(screen.queryByRole("list")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-93104c94f60856
  it.skip("shows the command once when it duplicates the label", () => {
    // WHY: only a DISTINCT command earns the muted second line.
    setBackground(1, [{ description: "npm run build", command: "npm run build" }]);
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("1 background task still running"));
    expect(screen.getAllByText("npm run build")).toHaveLength(1);
  });

  // TRIUNE-FULL-AUDIT-15462ea4d5e69f
  it.skip("exposes the panel as a labelled, non-modal dialog with a plain list", () => {
    // WHY: rows are informational, not actions — no menu roles.
    setBackground(2, [{ description: "One" }, { description: "Two" }]);
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge("2 background tasks still running"));

    const dialog = screen.getByRole("dialog", { name: "2 background tasks" });
    expect(dialog).not.toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("list")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("menuitem")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-fda3003ab819bc
  it.skip("opens via native keyboard activation (Enter and Space) without submitting", async () => {
    // WHY: fireEvent.keyDown never triggers a button's native click; only
    // user-event reproduces Enter-keydown / Space-keyup activation, which is
    // what keyboard users in the composer actually get.
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    setBackground(2, [{ description: "One" }, { description: "Two" }]);
    render(
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <BackgroundTaskIndicator />
      </form>,
    );
    const trigger = badge("2 background tasks still running");

    await user.tab();
    expect(trigger).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const dialog = screen.getByRole("dialog", { name: "2 background tasks" });
    // Radix moves focus into the panel on open; keyboard close returns it.
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
    expect(onSubmit).not.toHaveBeenCalled();

    await user.keyboard(" ");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("list")).toBeInTheDocument();
    expect(
      screen.getByRole("dialog", { name: "2 background tasks" }).contains(document.activeElement),
    ).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-985401cb0941bb
  it.skip("announces count changes through a polite live region, like the pill it replaced", () => {
    // WHY: the old pill carried role="status", so a screen reader heard every
    // count change without focus leaving the composer. The band must preserve
    // that announcement — the tally only, never a re-listing of every task.
    setBackground(2, [{ description: "Wait for CI" }, { description: "Build check" }]);
    const { container } = render(<BackgroundTaskIndicator />);
    const region = container.querySelector<HTMLElement>('[role="status"], [aria-live="polite"]');
    if (region === null) {
      throw new Error(
        "no polite live region found: count changes are not announced to screen readers",
      );
    }
    expect(region).toHaveTextContent("2 background tasks still running");
    expect(region).not.toHaveTextContent("Wait for CI");

    act(() =>
      setBackground(3, [
        { description: "Wait for CI" },
        { description: "Build check" },
        { description: "Deploy" },
      ]),
    );
    expect(region).toHaveTextContent("3 background tasks still running");
    expect(region).not.toHaveTextContent("Deploy");

    act(() => setBackground(0, []));
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-3270bee2a7edce
  it.skip("keeps complete command and output text in one-line ellipsis targets", () => {
    const command = `echo ${"y".repeat(300)}`;
    const output = "captured output ".repeat(40);
    setBackground(1, [{ command, output_preview: output }]);
    render(<BackgroundTaskIndicator />);
    fireEvent.click(badge());
    expect(screen.getByText(command)).toHaveClass("truncate");
    expect(screen.getByText(command)).toHaveAttribute("title", command);
    expect(screen.getByText(output.trim()).closest(".resource-description")).toHaveClass(
      "truncate",
    );
    expect(screen.getByText(output.trim()).closest(".resource-description")).toHaveAttribute(
      "title",
      output,
    );
    expect(screen.queryByRole("button", { name: /Expand command/ })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-30eb24e474321c
  it.skip("uses a real type=button trigger so toggling never submits the composer form", () => {
    const onSubmit = vi.fn();
    setBackground(1, [{ description: "One" }]);
    render(
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <BackgroundTaskIndicator />
      </form>,
    );
    const trigger = badge("1 background task still running");
    expect(trigger).toHaveAttribute("type", "button");
    fireEvent.click(trigger);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("shell resource contracts", () => {
  const task: BackgroundTaskInfo = {
    id: "display-id",
    source: "codex_native",
    resource_id: "item/7",
    status: "running",
    command: "printf actual-command",
    output_preview: "captured last line",
    resource_url: "/v1/sessions/conv-1/resources/shells/codex_native/item%2F7",
    can_open: true,
    can_stop: true,
    stop_url: "/v1/sessions/conv-1/resources/shells/codex_native/item%2F7/stop",
    stop_method: "POST",
  };
  function openResource(record: BackgroundTaskInfo) {
    const openView = vi.fn();
    liveShells([record]);
    setBackground(1, [record]);
    render(
      <WorkbenchProvider value={{ openView, openConversation: vi.fn() }}>
        <BackgroundTaskIndicator />
      </WorkbenchProvider>,
    );
    fireEvent.click(badge());
    return openView;
  }
  it("opens the exact resource beside and sends a scoped Orchestration focus request", () => {
    const openView = openResource(task);
    fireEvent.click(
      screen.getByRole("button", { name: "Open shell beside · printf actual-command" }),
    );
    expect(openView).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "terminal",
        conversationId: "conv-1",
        terminalId: "codex_native:item/7",
        shellResource: task,
      }),
      { beside: true },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Show printf actual-command in Orchestration" }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(openView).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: { kind: "chat", conversationId: "conv-1" },
        focusShellId: "codex_native:item/7",
        linkRequestId: expect.any(String),
      }),
    );
  });
  it("keeps the shelf open when stopping a shell instead of navigating", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(new Response(null, { status: 204 }));
    const openView = openResource(task);
    const stop = screen.getByRole("button", { name: "Stop actions for printf actual-command" });
    fireEvent.pointerDown(stop, { pointerType: "mouse", button: 0 });
    fireEvent.click(stop, { detail: 1 });
    await act(async () => {});
    expect(authenticatedFetch).toHaveBeenCalledExactlyOnceWith(task.stop_url, { method: "POST" });
    expect(openView).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeVisible();
  });
  // TRIUNE-FULL-AUDIT-421a6a4217058b
  it.skip.each(["codex_native", "registered_terminal"] as const)(
    "uses the exact %s service Stop route",
    async (source) => {
      const resourceUrl = `/v1/sessions/conv-1/resources/shells/${source}/item%2F7`;
      const stopUrl = `${resourceUrl}/stop`;
      vi.mocked(authenticatedFetch).mockResolvedValue(new Response(null, { status: 204 }));
      const openView = openResource({
        ...task,
        source,
        resource_url: resourceUrl,
        stop_url: stopUrl,
      });
      const status = screen.getByRole("button", { name: "Stop actions for printf actual-command" });
      fireEvent.pointerDown(status, { pointerType: "mouse", button: 0 });
      fireEvent.click(status, { detail: 1 });
      await act(async () => {});
      expect(authenticatedFetch).toHaveBeenCalledExactlyOnceWith(stopUrl, { method: "POST" });
      expect(openView).not.toHaveBeenCalled();
    },
  );
  // TRIUNE-FULL-AUDIT-24d3ff5e1b66d2
  it.skip.each([
    { can_stop: false },
    { can_stop: undefined },
    { resource_id: undefined },
    { stop_url: undefined },
    { stop_method: null },
    { status: "completed" },
  ])("does not offer Stop without live, explicit capabilities and identity: %j", (override) => {
    openResource({ ...task, ...override });
    expect(screen.queryByRole("button", { name: /Stop actions for/ })).toBeNull();
    expect(authenticatedFetch).not.toHaveBeenCalled();
  });
  // TRIUNE-FULL-AUDIT-76df77fcdca8c1
  it.skip("leaves old detail-only records readable without inventing shell actions or output", () => {
    const openView = openResource({
      id: "not-a-process-id",
      command: "same command",
      description: "Legacy details",
    });
    expect(screen.getByText("same command")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Open shell|Orchestration|Stop actions for/ }),
    ).toBeNull();
    expect(openView).not.toHaveBeenCalled();
  });
  // TRIUNE-FULL-AUDIT-c757a13be85f76
  it.skip("retains displayed output but removes Stop when live controls fail to refresh", () => {
    openResource(task);
    expect(screen.getByRole("button", { name: /Stop actions for/ })).toBeInTheDocument();
    liveShells([task], new Error("Runner offline"));
    act(() => setBackground(1, [{ ...task }]));
    expect(screen.queryByRole("button", { name: /Stop actions for/ })).toBeNull();
    expect(screen.getByText("captured last line")).toBeInTheDocument();
    const notice = getNotificationSnapshot().entries.find(
      (entry) => entry.id === "shell-popup:conv-1",
    );
    expect(notice).toMatchObject({
      title: "Could not refresh shell history",
      type: "error",
      visible: true,
      description: "Could not refresh shell history. Try again.",
      action: { label: "Retry" },
    });
  });
});
