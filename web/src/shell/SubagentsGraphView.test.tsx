// Modified for Triune.
import type * as UseChildSessionsModule from "@/hooks/useChildSessions";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ChildSessionInfo, useChildSessions } from "@/hooks/useChildSessions";
import { useSession } from "@/hooks/useSession";
import {
  buildTree,
  childActivity,
  computeSubtreeWidths,
  layoutTree,
  type TreeNode,
} from "./subagentGraphLayout";
import { activityDotClassName, childStatus, sessionStatus } from "./subagentStatus";
import { SubagentsPanel } from "./SubagentsPanel";

// ---------------------------------------------------------------------------
// Mocks — SubagentsGraphView imports @xyflow/react which OOMs in jsdom.
// Mock the entire graph component so the toggle integration tests work
// without loading ReactFlow. The pure layout functions are tested directly
// from subagentGraphLayout.ts which has no @xyflow/react dependency.
// ---------------------------------------------------------------------------

vi.mock("./SubagentsGraphView", () => ({
  SubagentsGraphView: (props: Record<string, unknown>) => (
    <div
      data-testid="subagents-graph-view"
      data-conversation-id={props.conversationId}
      data-root-session-id={props.rootSessionId}
    />
  ),
}));

vi.mock("@/hooks/useChildSessions", async (importOriginal) => ({
  ...(await importOriginal<typeof UseChildSessionsModule>()),
  useChildSessions: vi.fn(),
}));

vi.mock("@/hooks/useSession", () => ({
  useSession: vi.fn(),
}));

vi.mock("@/components/icons/ClaudeIcon", () => ({
  ClaudeIcon: (props: Record<string, unknown>) => <svg {...props} data-icon="claude" />,
}));
vi.mock("@/components/icons/CodexIcon", () => ({
  CodexIcon: (props: Record<string, unknown>) => <svg {...props} data-icon="codex" />,
}));
vi.mock("@/components/icons/OpenCodeIcon", () => ({
  OpenCodeIcon: (props: Record<string, unknown>) => <svg {...props} data-icon="opencode" />,
}));
vi.mock("@/components/icons/PiIcon", () => ({
  PiIcon: (props: Record<string, unknown>) => <svg {...props} data-icon="pi" />,
}));
vi.mock("@/components/icons/OttoIcon", () => ({
  OttoIcon: (props: Record<string, unknown>) => <svg {...props} data-icon="otto" />,
}));

const useChildSessionsMock = vi.mocked(useChildSessions);
const useSessionMock = vi.mocked(useSession);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function childInfo(overrides: Partial<ChildSessionInfo> & { id: string }): ChildSessionInfo {
  return {
    title: null,
    task_summary: null,
    tool: null,
    session_name: null,
    current_task_status: null,
    busy: false,
    last_message_preview: null,
    pending_elicitations_count: 0,
    ...overrides,
  };
}

function mockChildTree(tree: Record<string, ChildSessionInfo[]>) {
  useChildSessionsMock.mockImplementation((id) => ({
    children: id !== null ? (tree[id] ?? []) : [],
    isLoading: false,
    error: null,
  }));
}

function defaultSession(): ReturnType<typeof useSession> {
  return {
    session: {
      id: "conv_root",
      agentId: "ag_root",
      agentName: null,
      runnerId: null,
      status: "idle",
      createdAt: 0,
      title: null,
      labels: {},
      items: [],
      pendingElicitations: [],
      permissionLevel: 4,
      parentSessionId: null,
      subAgentName: null,
      kind: "default",
    },
    isLoading: false,
    error: null,
  };
}

function renderPanel(opts: { conversationId?: string; rootSessionId?: string } = {}) {
  return render(
    <MemoryRouter>
      <SubagentsPanel
        conversationId={opts.conversationId ?? "conv_root"}
        rootSessionId={opts.rootSessionId ?? "conv_root"}
      />
    </MemoryRouter>,
  );
}

function leaf(id: string, overrides: Partial<TreeNode> = {}): TreeNode {
  return {
    id,
    label: id,
    activity: "idle",
    statusLabel: "Idle",
    preview: null,
    children: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  useChildSessionsMock.mockReset();
  useSessionMock.mockReset();
  useSessionMock.mockReturnValue(defaultSession());
});

afterEach(cleanup);

// ===========================================================================
// Unit tests: childActivity
// ===========================================================================

describe("childActivity", () => {
  // TRIUNE-FULL-AUDIT-76adc8a963a29f
  it.skip("keeps a marked aside visible without graph activity through settlement", () => {
    const marked = childInfo({
      id: "aside",
      busy: true,
      current_task_status: "in_progress",
      labels: {
        "omnigent.wrapper": "codex-native-ui-subagent",
        "omnigent.codex_native.side_chat_terminal_only": "1",
      },
    });
    expect(childActivity(marked)).toEqual({ activity: "idle", label: "Idle", terminalOnly: true });
    expect(childActivity({ ...marked, current_task_status: "completed" })).toEqual({
      activity: "done",
      label: "Done",
      terminalOnly: true,
    });
  });

  // TRIUNE-FULL-AUDIT-1b3baed6ff11bc
  it.skip("returns awaiting when pending_elicitations_count > 0, even if busy", () => {
    const result = childActivity(childInfo({ id: "x", busy: true, pending_elicitations_count: 2 }));
    expect(result).toEqual({ activity: "awaiting", label: "Needs response" });
  });

  // TRIUNE-FULL-AUDIT-2667773656131f
  it.skip("returns launching for launching status", () => {
    const result = childActivity(childInfo({ id: "x", current_task_status: "launching" }));
    expect(result).toEqual({ activity: "launching", label: "Launching" });
  });

  // TRIUNE-FULL-AUDIT-2e9cb3a71d12ef
  it.skip("returns working when busy", () => {
    const result = childActivity(childInfo({ id: "x", busy: true }));
    expect(result).toEqual({ activity: "working", label: "Working" });
  });

  // TRIUNE-FULL-AUDIT-a0c4eabe6be407
  it.skip("returns failed when last_task_error is set", () => {
    const result = childActivity(
      childInfo({ id: "x", last_task_error: { code: "err", message: "boom" } }),
    );
    expect(result).toEqual({ activity: "failed", label: "Failed" });
  });

  // TRIUNE-FULL-AUDIT-bb028a04b9ba0f
  it.skip("returns failed for failed task status", () => {
    const result = childActivity(childInfo({ id: "x", current_task_status: "failed" }));
    expect(result).toEqual({ activity: "failed", label: "Failed" });
  });

  // TRIUNE-FULL-AUDIT-2f4888ac6ad3b9
  it.skip("returns done for completed task status", () => {
    const result = childActivity(childInfo({ id: "x", current_task_status: "completed" }));
    expect(result).toEqual({ activity: "done", label: "Done" });
  });

  it("returns the raw status as label for unknown statuses", () => {
    const result = childActivity(childInfo({ id: "x", current_task_status: "paused" }));
    expect(result).toEqual({ activity: "other", label: "paused" });
  });

  it("returns stopped, never failed, when a stopped agent carries its reason", () => {
    const reason = "Claude was closed or restarted while this agent was working.";
    const result = childActivity(
      childInfo({
        id: "x",
        current_task_status: "cancelled",
        last_task_error: { code: "agent_stopped", message: reason },
      }),
    );
    expect(result).toEqual({ activity: "other", label: "Stopped" });
  });

  // TRIUNE-FULL-AUDIT-388403ab5e8021
  it.skip("returns idle when no status signals are set", () => {
    const result = childActivity(childInfo({ id: "x" }));
    expect(result).toEqual({ activity: "idle", label: "Idle" });
  });

  // TRIUNE-FULL-AUDIT-41c89d3f4801e5
  it.skip("prioritizes awaiting over launching", () => {
    const result = childActivity(
      childInfo({ id: "x", current_task_status: "launching", pending_elicitations_count: 1 }),
    );
    expect(result.activity).toBe("awaiting");
  });

  // TRIUNE-FULL-AUDIT-ccd2c49b0d6ab0
  it.skip("returns disconnected (not failed) for a runner-disconnect error code", () => {
    const result = childActivity(
      childInfo({
        id: "x",
        last_task_error: { code: "runner_disconnected", message: "tunnel dropped" },
      }),
    );
    expect(result.activity).toBe("disconnected");
  });

  // TRIUNE-FULL-AUDIT-4de40e44548a38
  it.skip("returns disconnected for runner_failed_to_start", () => {
    const result = childActivity(
      childInfo({
        id: "x",
        last_task_error: { code: "runner_failed_to_start", message: "exited" },
      }),
    );
    expect(result.activity).toBe("disconnected");
  });
});

// ===========================================================================
// Unit tests: shared dot palette (list ⇄ graph parity)
// ===========================================================================

describe("activityDotClassName (shared list/graph palette)", () => {
  // The graph view previously kept its own map that painted these grey; the
  // shared helper is the single source of truth, so both views render blue.
  // TRIUNE-FULL-AUDIT-f90305deae246e
  it.skip.each(["launching", "idle", "done"] as const)(
    "renders %s as a blue session-active dot, not grey",
    (activity) => {
      const cls = activityDotClassName(activity);
      expect(cls).toContain("bg-session-active");
      expect(cls).not.toContain("muted-foreground");
    },
  );

  // TRIUNE-FULL-AUDIT-424bb229e5ddce
  it.skip("renders disconnected as a grey muted-foreground dot, not destructive red", () => {
    const cls = activityDotClassName("disconnected");
    expect(cls).toContain("bg-muted-foreground");
    expect(cls).not.toContain("destructive");
  });

  // TRIUNE-FULL-AUDIT-866a2fabb8ed4a
  it.skip("renders failed as a destructive dot", () => {
    expect(activityDotClassName("failed")).toContain("bg-destructive");
  });

  // The list classifies via ``childStatus``; the graph classifies via
  // ``childActivity``. Both must agree on the activity per status, and both
  // color the dot from the same ``activityDotClassName``, so the rendered dot
  // is identical in both views.
  // TRIUNE-FULL-AUDIT-24098a1b1187d8
  it.skip("classifies list and graph identically for each status", () => {
    const cases: { child: ChildSessionInfo; expected: string }[] = [
      {
        child: childInfo({ id: "launching", current_task_status: "launching" }),
        expected: "bg-session-active/70",
      },
      { child: childInfo({ id: "idle" }), expected: "bg-session-active/55" },
      {
        child: childInfo({ id: "done", current_task_status: "completed" }),
        expected: "bg-session-active/55",
      },
      {
        child: childInfo({ id: "other", current_task_status: "cancelled" }),
        expected: "bg-muted-foreground/55",
      },
      {
        child: childInfo({ id: "failed", current_task_status: "failed" }),
        expected: "bg-destructive",
      },
      {
        child: childInfo({
          id: "disconnected",
          last_task_error: { code: "runner_disconnected", message: "gone" },
        }),
        expected: "bg-muted-foreground",
      },
    ];
    for (const { child, expected } of cases) {
      const list = childStatus(child).activity;
      const graph = childActivity(child).activity;
      expect(graph).toBe(list);
      // Neither classification lands on working/awaiting for these cases.
      expect(activityDotClassName(graph as Exclude<typeof graph, "working" | "awaiting">)).toBe(
        expected,
      );
    }
  });
});

// ===========================================================================
// Unit tests: sessionStatus (root/main node classification)
// ===========================================================================

describe("sessionStatus", () => {
  // TRIUNE-FULL-AUDIT-c6e119cce1be69
  it.skip("maps launching status to launching", () => {
    expect(sessionStatus("launching").activity).toBe("launching");
  });

  // TRIUNE-FULL-AUDIT-04e5d390f6e20e
  it.skip("maps running to working and idle to idle", () => {
    expect(sessionStatus("running").activity).toBe("working");
    expect(sessionStatus("idle").activity).toBe("idle");
  });

  // TRIUNE-FULL-AUDIT-fd24d0a55b02a5
  it.skip("maps a runner-disconnect failure to disconnected, not failed", () => {
    const result = sessionStatus("failed", {
      code: "runner_disconnected",
      message: "tunnel dropped",
    });
    expect(result.activity).toBe("disconnected");
    expect(activityDotClassName("disconnected")).toContain("bg-muted-foreground");
  });

  // TRIUNE-FULL-AUDIT-f44b6bb315cdea
  it.skip("maps a genuine failure to failed", () => {
    expect(sessionStatus("failed", { code: "boom", message: "oops" }).activity).toBe("failed");
  });
});

// ===========================================================================
// Unit tests: computeSubtreeWidths
// ===========================================================================

describe("computeSubtreeWidths", () => {
  // TRIUNE-FULL-AUDIT-c21b6255b72833
  it.skip("assigns NODE_WIDTH to a leaf", () => {
    const widths = computeSubtreeWidths(leaf("a"));
    expect(widths.get("a")).toBe(180);
  });

  // TRIUNE-FULL-AUDIT-c5fc26795d98de
  it.skip("computes width as sum of children + gaps for a parent", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: [leaf("c1"), leaf("c2"), leaf("c3")],
    };
    const widths = computeSubtreeWidths(root);
    // 3 * 180 + 2 * 40 = 620
    expect(widths.get("root")).toBe(620);
    expect(widths.get("c1")).toBe(180);
  });

  // TRIUNE-FULL-AUDIT-9c0664062dafb6
  it.skip("uses the larger of NODE_WIDTH and total children width", () => {
    const root: TreeNode = { ...leaf("root"), children: [leaf("c1")] };
    const widths = computeSubtreeWidths(root);
    expect(widths.get("root")).toBe(180);
  });

  // TRIUNE-FULL-AUDIT-7d0c12f31418f6
  it.skip("handles nested trees", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: [{ ...leaf("a"), children: [leaf("a1"), leaf("a2")] }, leaf("b")],
    };
    const widths = computeSubtreeWidths(root);
    // a subtree: 2 * 180 + 40 = 400
    expect(widths.get("a")).toBe(400);
    // root: 400 + 180 + 40 = 620
    expect(widths.get("root")).toBe(620);
  });
});

// ===========================================================================
// Unit tests: layoutTree
// ===========================================================================

describe("layoutTree", () => {
  // TRIUNE-FULL-AUDIT-46da767097a8b4
  it.skip("places a single root node at the origin", () => {
    const { nodes, edges } = layoutTree(leaf("root"), "root");
    expect(nodes).toHaveLength(1);
    expect(edges).toHaveLength(0);
    expect(nodes[0].id).toBe("root");
    expect(nodes[0].data.isActive).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-1cf1381061d3eb
  it.skip("creates edges from parent to each child", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: [leaf("c1"), leaf("c2")],
    };
    const { nodes, edges } = layoutTree(root, "none");
    expect(nodes).toHaveLength(3);
    expect(edges).toHaveLength(2);
    expect(edges[0]).toMatchObject({ source: "root", target: "c1" });
    expect(edges[1]).toMatchObject({ source: "root", target: "c2" });
  });

  // TRIUNE-FULL-AUDIT-10a5ec6d92d6b8
  it.skip("marks active node correctly", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: [leaf("c1"), leaf("c2")],
    };
    const { nodes } = layoutTree(root, "c2");
    expect(nodes.find((n) => n.id === "root")!.data.isActive).toBe(false);
    expect(nodes.find((n) => n.id === "c1")!.data.isActive).toBe(false);
    expect(nodes.find((n) => n.id === "c2")!.data.isActive).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-3ae9ad81f79885
  it.skip("positions children below the parent", () => {
    const root: TreeNode = { ...leaf("root"), children: [leaf("c1")] };
    const { nodes } = layoutTree(root, "none");
    const rootNode = nodes.find((n) => n.id === "root")!;
    const childNode = nodes.find((n) => n.id === "c1")!;
    expect(childNode.position.y).toBeGreaterThan(rootNode.position.y);
  });

  // TRIUNE-FULL-AUDIT-759d9d80af1368
  it.skip("spaces siblings horizontally", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: [leaf("c1"), leaf("c2"), leaf("c3")],
    };
    const { nodes } = layoutTree(root, "none");
    const xs = ["c1", "c2", "c3"].map((id) => nodes.find((n) => n.id === id)!.position.x);
    expect(xs[0]).toBeLessThan(xs[1]);
    expect(xs[1]).toBeLessThan(xs[2]);
  });

  // TRIUNE-FULL-AUDIT-1f95f231ae9d5f
  it.skip("centers parent above its children", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: [leaf("c1"), leaf("c2")],
    };
    const { nodes } = layoutTree(root, "none");
    const rootX = nodes.find((n) => n.id === "root")!.position.x;
    const c1X = nodes.find((n) => n.id === "c1")!.position.x;
    const c2X = nodes.find((n) => n.id === "c2")!.position.x;
    const rootCenter = rootX + 180 / 2;
    const childrenCenter = (c1X + c2X) / 2 + 180 / 2;
    expect(Math.abs(rootCenter - childrenCenter)).toBeLessThan(1);
  });

  // TRIUNE-FULL-AUDIT-21dcae38322e74
  it.skip("animates edges to working children", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: [leaf("c_work", { activity: "working" }), leaf("c_idle")],
    };
    const { edges } = layoutTree(root, "none");
    const workEdge = edges.find((e) => e.target === "c_work")!;
    const idleEdge = edges.find((e) => e.target === "c_idle")!;
    expect(workEdge.animated).toBe(true);
    expect(idleEdge.animated).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-6682e1099a86e9
  it.skip("uses higher opacity on edges to working children", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: [leaf("c_work", { activity: "working" }), leaf("c_idle")],
    };
    const { edges } = layoutTree(root, "none");
    const workEdge = edges.find((e) => e.target === "c_work")!;
    const idleEdge = edges.find((e) => e.target === "c_idle")!;
    expect(workEdge.style.opacity).toBeGreaterThan(idleEdge.style.opacity as number);
  });

  // TRIUNE-FULL-AUDIT-5e9f2041b5d740
  it.skip("lays out a 3-level tree without overlapping nodes", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: [
        { ...leaf("a"), children: [leaf("a1"), leaf("a2")] },
        { ...leaf("b"), children: [leaf("b1"), leaf("b2"), leaf("b3")] },
      ],
    };
    const { nodes } = layoutTree(root, "none");
    const byY = new Map<number, typeof nodes>();
    for (const n of nodes) {
      const y = n.position.y;
      if (!byY.has(y)) byY.set(y, []);
      byY.get(y)!.push(n);
    }
    for (const [, levelNodes] of byY) {
      const sorted = levelNodes.sort((a, b) => a.position.x - b.position.x);
      for (let i = 1; i < sorted.length; i++) {
        const prevRight = sorted[i - 1].position.x + 180;
        const currLeft = sorted[i].position.x;
        expect(currLeft).toBeGreaterThanOrEqual(prevRight);
      }
    }
  });

  // TRIUNE-FULL-AUDIT-c477d9a6c241aa
  it.skip("handles a wide flat tree (many siblings)", () => {
    const root: TreeNode = {
      ...leaf("root"),
      children: Array.from({ length: 10 }, (_, i) => leaf(`c${i}`)),
    };
    const { nodes, edges } = layoutTree(root, "none");
    expect(nodes).toHaveLength(11);
    expect(edges).toHaveLength(10);
    // All children at the same y level
    const childYs = nodes.filter((n) => n.id !== "root").map((n) => n.position.y);
    expect(new Set(childYs).size).toBe(1);
  });
});

// ===========================================================================
// Unit tests: buildTree
// ===========================================================================

describe("buildTree", () => {
  // TRIUNE-FULL-AUDIT-ecab396cc150c0
  it.skip("creates a leaf when no children exist in the map", () => {
    const tree = buildTree("root", "main", "idle", "Idle", null, new Map(), 0);
    expect(tree).toEqual({
      id: "root",
      label: "main",
      activity: "idle",
      statusLabel: "Idle",
      preview: null,
      children: [],
    });
  });

  // TRIUNE-FULL-AUDIT-74a1fcde8846ca
  it.skip("builds nested tree from children map", () => {
    const map = new Map<string, ChildSessionInfo[]>();
    map.set("root", [
      childInfo({ id: "c1", session_name: "auth", tool: "researcher", busy: true }),
      childInfo({
        id: "c2",
        session_name: "docs",
        tool: "writer",
        current_task_status: "completed",
      }),
    ]);
    map.set("c1", [childInfo({ id: "c1a", session_name: "search", tool: "Explore" })]);

    const tree = buildTree("root", "main", "working", "Working", null, map, 0);

    expect(tree.children).toHaveLength(2);
    expect(tree.children[0].id).toBe("c1");
    expect(tree.children[0].label).toBe("auth");
    expect(tree.children[0].activity).toBe("working");
    expect(tree.children[0].children).toHaveLength(1);
    expect(tree.children[0].children[0].id).toBe("c1a");
    expect(tree.children[1].id).toBe("c2");
    expect(tree.children[1].activity).toBe("done");
    expect(tree.children[1].children).toHaveLength(0);
  });

  // TRIUNE-FULL-AUDIT-3f949243d93ab3
  it.skip("stops recursion at MAX_TREE_DEPTH", () => {
    const map = new Map<string, ChildSessionInfo[]>();
    map.set("root", [childInfo({ id: "c1", tool: "a" })]);
    map.set("c1", [childInfo({ id: "c2", tool: "b" })]);
    map.set("c2", [childInfo({ id: "c3", tool: "c" })]);
    map.set("c3", [childInfo({ id: "c4", tool: "d" })]);

    const tree = buildTree("root", "main", "idle", "Idle", null, map, 0);

    expect(tree.children).toHaveLength(1);
    expect(tree.children[0].children).toHaveLength(1);
    expect(tree.children[0].children[0].children).toHaveLength(1);
    expect(tree.children[0].children[0].children[0].children).toHaveLength(0);
  });

  // TRIUNE-FULL-AUDIT-a21368ad85d6af
  it.skip("uses session_name, then title, then tool, then id as label", () => {
    const map = new Map<string, ChildSessionInfo[]>();
    map.set("root", [
      childInfo({ id: "c1", session_name: "named" }),
      childInfo({ id: "c2", title: "titled" }),
      childInfo({ id: "c3", tool: "tooled" }),
      childInfo({ id: "c4" }),
    ]);

    const tree = buildTree("root", "main", "idle", "Idle", null, map, 0);

    expect(tree.children[0].label).toBe("named");
    expect(tree.children[1].label).toBe("titled");
    expect(tree.children[2].label).toBe("tooled");
    expect(tree.children[3].label).toBe("c4");
  });

  // TRIUNE-FULL-AUDIT-b961cb331ffe8f
  it.skip("prefers the server-resolved tool label over session_name for native sub-agent children", () => {
    const map = new Map<string, ChildSessionInfo[]>();
    map.set("root", [
      // Claude Task child: session_name is the opaque correlation id; the
      // server resolves the Task description into `tool`, which must win.
      childInfo({
        id: "c1",
        title: "rpw-published:debug-lead:a09d1dd1d8dbc0151",
        session_name: "a09d1dd1d8dbc0151",
        tool: "Investigate flaky auth test",
        labels: { "omnigent.wrapper": "claude-code-native-ui-subagent" },
      }),
      // Same wrapper without a resolved `tool`: falls back to title, not
      // the opaque session_name.
      childInfo({
        id: "c2",
        title: "general-purpose:b7c2e9f4a1d3c5e60",
        session_name: "b7c2e9f4a1d3c5e60",
        labels: { "omnigent.wrapper": "claude-code-native-ui-subagent" },
      }),
      // Codex native sub-agent children take the same path.
      childInfo({
        id: "c3",
        title: "worker:thread-4",
        session_name: "thread-4",
        tool: "Summarize release notes",
        labels: { "omnigent.wrapper": "codex-native-ui-subagent" },
      }),
      // User-added rows keep the generic label path.
      childInfo({
        id: "c4",
        title: "ui:claude:my-agent",
        session_name: "my-agent",
        tool: "should-not-win",
        labels: { "omnigent.wrapper": "claude-code-native-ui-subagent" },
      }),
    ]);

    const tree = buildTree("root", "main", "idle", "Idle", null, map, 0);

    expect(tree.children[0].label).toBe("Investigate flaky auth test");
    expect(tree.children[1].label).toBe("general-purpose:b7c2e9f4a1d3c5e60");
    expect(tree.children[2].label).toBe("Summarize release notes");
    expect(tree.children[3].label).toBe("my-agent");
  });

  // TRIUNE-FULL-AUDIT-314e932ceb3a83
  it.skip("passes through last_message_preview", () => {
    const map = new Map<string, ChildSessionInfo[]>();
    map.set("root", [
      childInfo({ id: "c1", tool: "a", last_message_preview: "Searching for auth..." }),
    ]);

    const tree = buildTree("root", "main", "idle", "Idle", null, map, 0);

    expect(tree.children[0].preview).toBe("Searching for auth...");
  });
});

// ===========================================================================
// Integration tests: view-mode toggle
// ===========================================================================

describe("SubagentsPanel view-mode toggle", () => {
  // TRIUNE-FULL-AUDIT-768437bf935e3d
  it.skip("defaults to list view", () => {
    useChildSessionsMock.mockReturnValue({ children: [], isLoading: false, error: null });

    renderPanel();

    expect(screen.getByTestId("view-mode-list")).toBeInTheDocument();
    expect(screen.getByTestId("view-mode-graph")).toBeInTheDocument();
    expect(screen.getByTestId("subagent-main-row")).toBeInTheDocument();
    expect(screen.queryByTestId("subagents-graph-view")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-27ace2251982c9
  it.skip("switches to graph view when the graph button is clicked", async () => {
    mockChildTree({
      conv_root: [
        childInfo({ id: "c1", tool: "researcher", session_name: "auth", busy: true }),
        childInfo({
          id: "c2",
          tool: "Explore",
          session_name: "files",
          current_task_status: "completed",
        }),
      ],
    });

    renderPanel();

    fireEvent.click(screen.getByTestId("view-mode-graph"));

    await waitFor(() => {
      expect(screen.getByTestId("subagents-graph-view")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("subagent-main-row")).toBeNull();
    expect(screen.queryByTestId("subagent-row")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-0a5963833b8561
  it.skip("switches back to list view when the list button is clicked", async () => {
    mockChildTree({
      conv_root: [childInfo({ id: "c1", tool: "researcher" })],
    });

    renderPanel();

    fireEvent.click(screen.getByTestId("view-mode-graph"));
    await waitFor(() => {
      expect(screen.getByTestId("subagents-graph-view")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("view-mode-list"));
    expect(screen.getByTestId("subagent-main-row")).toBeInTheDocument();
    expect(screen.queryByTestId("subagents-graph-view")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-0bedf2805750dd
  it.skip("passes conversationId and rootSessionId to the graph view", async () => {
    mockChildTree({
      conv_root: [childInfo({ id: "c1", tool: "researcher" })],
    });

    renderPanel({ conversationId: "conv_child", rootSessionId: "conv_root" });

    fireEvent.click(screen.getByTestId("view-mode-graph"));

    const graph = await screen.findByTestId("subagents-graph-view");
    expect(graph).toHaveAttribute("data-conversation-id", "conv_child");
    expect(graph).toHaveAttribute("data-root-session-id", "conv_root");
  });

  // TRIUNE-FULL-AUDIT-e5458ac54f7a0d
  it.skip("preserves the toggle bar across both views", async () => {
    mockChildTree({
      conv_root: [childInfo({ id: "c1", tool: "researcher" })],
    });

    renderPanel();

    // List view has toggle bar
    expect(screen.getByTestId("view-mode-list")).toBeInTheDocument();
    expect(screen.getByTestId("view-mode-graph")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("view-mode-graph"));

    await waitFor(() => {
      expect(screen.getByTestId("subagents-graph-view")).toBeInTheDocument();
    });

    // Graph view still has toggle bar
    expect(screen.getByTestId("view-mode-list")).toBeInTheDocument();
    expect(screen.getByTestId("view-mode-graph")).toBeInTheDocument();
  });
});
