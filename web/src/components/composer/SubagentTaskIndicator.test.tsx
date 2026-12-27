// Modified for Triune.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChildSessionInfo } from "@/hooks/useChildSessions";
import { SubagentTaskIndicator } from "./SubagentTaskIndicator";

const useChildSessionsMock = vi.fn();
vi.mock("@/hooks/useChildSessions", () => ({
  useChildSessions: (conversationId: string | null) => useChildSessionsMock(conversationId),
}));

function child(overrides: Partial<ChildSessionInfo>): ChildSessionInfo {
  return {
    id: overrides.id ?? "child-1",
    title: overrides.title ?? null,
    task_summary: overrides.task_summary ?? null,
    tool: overrides.tool ?? null,
    session_name: overrides.session_name ?? null,
    labels: overrides.labels ?? {},
    current_task_status: overrides.current_task_status ?? null,
    last_task_error: overrides.last_task_error ?? null,
    failure_dispatch_id: overrides.failure_dispatch_id,
    failure_report_confirmed: overrides.failure_report_confirmed,
    busy: overrides.busy ?? false,
    last_message_preview: overrides.last_message_preview ?? null,
    pending_elicitations_count: overrides.pending_elicitations_count ?? 0,
    routed_model: overrides.routed_model ?? null,
  };
}

function setChildren(children: ChildSessionInfo[]) {
  useChildSessionsMock.mockReturnValue({ children, isLoading: false, error: null });
}

function renderIndicator(conversationId: string | null = "conv-1", route = "/") {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <SubagentTaskIndicator conversationId={conversationId} />
    </MemoryRouter>,
  );
}

beforeEach(() => setChildren([]));
afterEach(() => {
  cleanup();
  useChildSessionsMock.mockReset();
});

describe("SubagentTaskIndicator", () => {
  // TRIUNE-FULL-AUDIT-337a46a3e388dc
  it.skip("self-hides without requiring a router", () => {
    const { container } = render(<SubagentTaskIndicator conversationId={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-f1c17028d71597
  it.skip("renders nothing without a conversation", () => {
    const { container } = renderIndicator(null);
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-114d89eb8f1704
  it.skip("renders nothing when every sub-agent is settled", () => {
    setChildren([child({ id: "done", current_task_status: "completed" })]);
    const { container } = renderIndicator();
    expect(container).toBeEmptyDOMElement();
  });

  it("counts direct children by status while excluding successful siblings", () => {
    setChildren([
      child({ id: "working", busy: true }),
      child({ id: "parked", busy: true, pending_elicitations_count: 1 }),
      child({
        id: "disconnected",
        current_task_status: "failed",
        last_task_error: { code: "runner_disconnected", message: "Runner tunnel dropped" },
      }),
      child({ id: "failed", current_task_status: "failed" }),
      child({ id: "done", current_task_status: "completed" }),
    ]);
    renderIndicator();

    const pill = screen.getByTestId("subagent-task-pill");
    expect(pill).toHaveTextContent("1 active · 1 needs response · 1 disconnected · 1 failed");
    expect(pill).toHaveAttribute("data-state", "error");
    expect(pill).toHaveAccessibleName(
      "4 sub-agents: 1 active, 1 needs response, 1 disconnected, 1 failed",
    );
    expect(pill.querySelector("svg")).toHaveAttribute("stroke-width", "1.5");
    expect(useChildSessionsMock).toHaveBeenCalledWith("conv-1");
  });

  it("shows only the total on the shelf and exposes the breakdown on hover", async () => {
    setChildren([child({ busy: true }), child({ id: "failed", current_task_status: "failed" })]);
    render(
      <MemoryRouter>
        <SubagentTaskIndicator conversationId="conv-1" shelf />
      </MemoryRouter>,
    );
    const breakdown = "2 sub-agents: 1 active, 1 failed";
    const pill = screen.getByRole("button", { name: breakdown });
    expect(pill).toHaveTextContent(/^Agents\s*2$/);
    await userEvent.hover(pill);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(breakdown);
    await userEvent.click(pill);
    expect(screen.getByRole("dialog", { name: breakdown })).toBeVisible();
  });

  it("shows state labels and honest navigation targets in the popover", () => {
    setChildren([
      child({ id: "working", busy: true, task_summary: "Investigate auth", tool: "researcher" }),
      child({ id: "parked", pending_elicitations_count: 1, session_name: "docs" }),
      child({
        id: "failed",
        current_task_status: "failed",
        last_task_error: { code: "tool_error", message: "Tool failed" },
        title: "Review failure",
      }),
    ]);
    renderIndicator(
      "conv-1",
      "/c/conv-1?file=README.md&diff=1&comment=c1&view=changed&message=msg-1&debug=1",
    );
    fireEvent.click(screen.getByTestId("subagent-task-pill"));

    const workingStatus = screen
      .getAllByRole("status")
      .find((status) => status.textContent === "Running");
    expect(workingStatus).toBeDefined();
    expect(workingStatus).toHaveTextContent("Running");
    // The active spinner must use the shared RunningDot (same component as the
    // sidebar), not a one-off inline loader.
    expect(workingStatus?.querySelector('[data-testid="running-dot"]')).toBeInTheDocument();
    expect(
      screen.getAllByRole("status").some((status) => status.textContent === "Needs response"),
    ).toBe(true);
    expect(screen.getAllByRole("status").some((status) => status.textContent === "Failed")).toBe(
      true,
    );
    expect(screen.getByRole("link", { name: "Open chat beside · researcher" })).toHaveAttribute(
      "href",
      "/c/working?debug=1",
    );
  });

  it("leaves modified chat links to the browser without dismissing the shelf", () => {
    setChildren([child({ busy: true, tool: "Ada" })]);
    renderIndicator();
    fireEvent.click(screen.getByTestId("subagent-task-pill"));
    const chat = screen.getByRole("link", { name: "Open chat beside · Ada" });
    expect(chat).toHaveAttribute("href", "/c/child-1");
    for (const modifier of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) {
      // Observe the browser handoff after React, then spare jsdom the actual navigation.
      let prevented: boolean | undefined;
      window.addEventListener(
        "click",
        (event) => {
          prevented = event.defaultPrevented;
          event.preventDefault();
        },
        { once: true },
      );
      fireEvent.click(chat, { [modifier]: true });
      expect(prevented).toBe(false);
      expect(screen.getByRole("dialog")).toBeVisible();
    }
    fireEvent.click(chat);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("counts active work and decisions separately while a failed report reaches the parent", () => {
    const failed = child({
      id: "worker",
      current_task_status: "failed",
      failure_dispatch_id: "turn-1",
      last_task_error: { code: "tool_error", message: "Compiler failed" },
    });
    const sibling = child({ id: "sibling", current_task_status: "in_progress" });
    const decision = child({ id: "decision", busy: true, pending_elicitations_count: 1 });
    setChildren([failed, sibling, decision]);
    const view = renderIndicator();
    const renderUpdates = (...rows: ChildSessionInfo[]) => {
      setChildren(rows);
      view.rerender(
        <MemoryRouter>
          <SubagentTaskIndicator conversationId="conv-1" />
        </MemoryRouter>,
      );
    };
    const pill = screen.getByTestId("subagent-task-pill");
    expect(pill).toHaveAccessibleName("3 sub-agents: 1 active, 1 needs response, 1 failed");
    renderUpdates({ ...failed, failure_report_confirmed: true }, sibling, decision);
    expect(pill).toHaveAccessibleName("2 sub-agents: 1 active, 1 needs response");
    fireEvent.click(pill);
    expect(screen.queryByText("Failed")).toBeNull();
    renderUpdates({ ...failed, failure_report_confirmed: true }, sibling, {
      ...decision,
      pending_elicitations_count: 0,
    });
    expect(pill).toHaveAccessibleName("2 sub-agents: 2 active");
    expect(screen.queryByText("Needs response")).toBeNull();
    renderUpdates({ ...failed, failure_dispatch_id: "turn-2" });
    expect(pill).toHaveAccessibleName("1 sub-agent: 1 failed");
    renderUpdates(child({ id: failed.id, busy: true, current_task_status: "in_progress" }));
    expect(pill).toHaveAccessibleName("1 sub-agent: 1 active");
    renderUpdates(
      child({
        id: failed.id,
        current_task_status: "cancelled",
        last_task_error: { code: "agent_stopped", message: "Claude was closed." },
      }),
    );
    expect(screen.queryByTestId("subagent-task-pill")).toBeNull();
    renderUpdates(child({ id: failed.id, current_task_status: "completed" }));
    expect(screen.queryByTestId("subagent-task-pill")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-e9f75a29fe1635
  it.skip("renders disconnected sub-agents as a quiet non-destructive state", () => {
    setChildren([
      child({
        id: "disconnected",
        current_task_status: "failed",
        last_task_error: { code: "runner_disconnected", message: "Runner tunnel dropped" },
      }),
    ]);
    renderIndicator();

    const pill = screen.getByTestId("subagent-task-pill");
    expect(pill).toHaveAttribute("data-state", "quiet");
    expect(pill).not.toHaveClass("text-destructive", "text-warning");
    expect(pill).toHaveAccessibleName("1 sub-agent: 1 disconnected");

    fireEvent.click(pill);
    const disconnectedStatus = screen
      .getAllByRole("status")
      .find((status) => status.textContent === "Disconnected");
    expect(disconnectedStatus).toHaveClass("bg-secondary");
    expect(screen.getByRole("link", { name: "Open chat beside · Agent" })).toBeInTheDocument();
  });

  it("uses the parked trigger treatment for a pending decision", () => {
    setChildren([child({ id: "parked", busy: true, pending_elicitations_count: 1 })]);
    renderIndicator();
    const pill = screen.getByTestId("subagent-task-pill");
    expect(pill).toHaveAttribute("data-state", "parked");
    expect(pill).toHaveClass("text-warning");
    expect(pill).toHaveAccessibleName("1 sub-agent: 1 needs response");
  });
});
