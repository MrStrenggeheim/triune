// Modified for Triune.
import { expect, it } from "vitest";
import {
  branchRoots,
  branchParent,
  branchDescendantCounts,
  branchDescendants,
  createBranchIndex,
  branchSectionAssignments,
  branchSource,
  SIDEBAR_PARENT_LABEL,
  SUBCHAT_PARENT_LABEL,
  SUBCHAT_POLICY_LABEL,
  visibleBranchRows,
  type BranchConversation,
} from "./conversationBranches";
import { conversation } from "@/test/sidebarMockHelpers";
import { QUOTE_SUBCHAT_HISTORY_LABEL } from "./inheritedHistory";

function branch(id: string, parent?: string): BranchConversation {
  return {
    ...conversation(id),
    labels: parent ? { [SUBCHAT_POLICY_LABEL]: id } : {},
    branch: parent
      ? { source_conversation_id: parent, reference_only: true, recovery: "replay" }
      : null,
  };
}

it("reuses parent lookups across a wide expanded tree and collapsed status queries", () => {
  const root = branch("root");
  let parentReads = 0;
  const siblings = Array.from({ length: 256 }, (_, i) => ({
    ...branch(`child-${i}`),
    get labels() {
      parentReads++;
      return { [SIDEBAR_PARENT_LABEL]: root.id };
    },
  }));
  const leaves = siblings.map((row) => branch(`leaf-${row.id}`, row.id));
  const index = createBranchIndex([root, ...siblings, ...leaves]);
  const readsAfterIndexing = parentReads;
  const expanded = new Set([root.id, ...siblings.map((row) => row.id)]);
  const visible = index.visibleRows([root], expanded);
  const descendants = index.descendants(root.id);
  for (const [i, sibling] of siblings.entries()) {
    expect(visible[2 * i + 1]).toBe(sibling);
    expect(visible[2 * i + 2]).toBe(leaves[i]);
    expect(descendants[i]).toBe(sibling);
    expect(descendants[siblings.length + i]).toBe(leaves[i]);
    expect(index.children(sibling)[0]).toBe(leaves[i]);
    expect(index.descendants(sibling.id)[0]).toBe(leaves[i]);
  }
  expect(parentReads).toBe(readsAfterIndexing);
});

it("keeps archive filtering local to disclosure and bounds same-section cycles and duplicates", () => {
  const root = branch("root", "grandchild");
  const child = branch("child", root.id);
  const archived = { ...branch("archived", root.id), archived: true };
  const grandchild = branch("grandchild", child.id);
  const hidden = branch("hidden", root.id);
  const index = createBranchIndex(
    [grandchild, hidden, child, archived, root, { ...child }, branch("nested", hidden.id)],
    new Map([
      ["hidden", "hidden-project"],
      ["nested", "hidden-project"],
    ]),
  );
  expect(index.children(root)).toEqual([child, child]);
  expect(index.children({ ...root, archived: true })).toEqual([archived]);
  expect(index.descendants(root.id, 2)).toEqual([child, archived]);
  expect(index.descendants(root.id, Infinity)).toEqual([child, archived, grandchild]);
  expect(index.visibleRows([root], new Set([root.id, child.id, grandchild.id]))).toEqual([
    root,
    child,
    grandchild,
  ]);
});

it("roots each cycle at its first sorted member even when a descendant comes first", () => {
  const rows = [
    branch("detail", "b"),
    branch("orphan", "private"),
    branch("a", "c"),
    branch("x", "y"),
    branch("b", "a"),
    branch("c", "b"),
    branch("y", "x"),
    branch("filed", "b"),
    branch("self", "self"),
  ];
  const before = structuredClone(rows);
  const sections = new Map([["filed", "project"]]);
  const index = createBranchIndex(rows, sections);
  const visible = (...expanded: string[]) =>
    index.visibleRows(rows, new Set(expanded)).map((row) => row.id);
  const roots = ["orphan", "a", "x", "filed", "self"];
  expect(branchRoots(rows, sections).map((row) => row.id)).toEqual(roots);
  expect(branchRoots([...rows].reverse(), sections).map((row) => row.id)).toEqual([
    "self",
    "filed",
    "y",
    "c",
    "orphan",
  ]);
  expect(visible("b", "c")).toEqual(roots);
  expect(visible("a", "b", "c", "x", "y")).toEqual([
    "orphan",
    "a",
    "b",
    "detail",
    "c",
    "x",
    "y",
    "filed",
    "self",
  ]);
  expect(rows).toEqual(before);
});

it("walks a deep expanded branch iteratively with linear parent lookups", () => {
  const size = 20_000;
  let reads = 0;
  const rows = Array.from({ length: size }, (_, i) => ({
    ...branch(String(i)),
    get labels() {
      if (++reads > 4 * size) throw new Error("Repeated ancestor scans");
      return { [SIDEBAR_PARENT_LABEL]: i ? String(i - 1) : "" };
    },
  }));
  const ids = rows.map((row) => row.id);
  const reversed = [...rows].reverse();
  const index = createBranchIndex(reversed);
  expect(index.visibleRows(reversed, new Set(ids)).map((row) => row.id)).toEqual(ids);

  // Close the chain halfway down, leaving the first 10,000 sorted rows outside the cycle.
  const middle = rows[size / 2 - 1];
  const cyclic = [...reversed.slice(0, -1), branch("0", middle.id)];
  expect(branchRoots(cyclic)).toEqual([middle]);
});

it("keeps an expanded sidebar branch in its parent's archive scope", () => {
  const parent = branch("parent");
  const target = branch("target", parent.id);
  const sibling = branch("sibling", parent.id);
  const visible = (root: BranchConversation, child: BranchConversation) =>
    visibleBranchRows([root], [root, child, sibling], new Set([root.id])).map((row) => row.id);
  expect(visible(parent, { ...target, archived: true })).toEqual(["parent", "sibling"]);
  expect(visible({ ...parent, archived: true }, { ...target, archived: true })).toEqual([
    "parent",
    "target",
  ]);
  expect(visible(parent, target)).toEqual(["parent", "target", "sibling"]);
});

it("moves an ordinary root and its pinned shortcut under the explicit parent without inventing provenance", () => {
  const parent = branch("parent");
  const child = { ...branch("ordinary"), labels: { [SIDEBAR_PARENT_LABEL]: parent.id } };
  const sections = branchSectionAssignments([parent, child], new Map([[child.id, "pinned"]]));
  expect(branchRoots([parent, child], sections)).toEqual([parent]);
  expect(branchDescendants([parent, child], parent.id, sections)).toEqual([child]);
  expect(branchSource(child)).toBeUndefined();
  expect(branchParent({ ...child, labels: { [SIDEBAR_PARENT_LABEL]: "" } })).toBeUndefined();
});

it("retains legacy and current fork provenance independently of subchat placement", () => {
  const root = branch("root");
  const fork = { ...branch("fork", root.id), labels: { [SUBCHAT_PARENT_LABEL]: root.id } };
  const legacy = {
    ...branch("legacy", root.id),
    labels: { "omnigent.side_chat.source_id": root.id },
  };
  const native = {
    ...branch("native", root.id),
    parent_session_id: root.id,
    labels: { "omnigent.codex_native.agent_nickname": "Side chat" },
  };
  const oldQuote = {
    ...branch("old-quote", root.id),
    branch: { ...legacy.branch!, source_item_id: "answer" },
    labels: { [QUOTE_SUBCHAT_HISTORY_LABEL]: "answer" },
  };
  const moved = {
    ...branch("moved", root.id),
    labels: { [SUBCHAT_POLICY_LABEL]: "moved", [SUBCHAT_PARENT_LABEL]: fork.id },
  };
  const rows = [root, fork, legacy, native, oldQuote, moved];
  expect(branchRoots(rows).map((row) => row.id)).toEqual([root.id, fork.id]);
  expect(branchDescendants(rows, root.id)).toEqual([legacy, native, oldQuote]);
  expect(branchDescendants(rows, fork.id)).toEqual([moved]);
  expect(branchSource(fork)).toBe(root.id);
  expect(branchSource(moved)).toBe(root.id);
  expect(
    branchParent({ ...moved, labels: { ...moved.labels, [SUBCHAT_PARENT_LABEL]: "" } }),
  ).toBeUndefined();
});

// TRIUNE-FULL-AUDIT-4b164a3d23ddc8
it.skip("collects only revealable filtered descendants, independently of disclosure and delegation", () => {
  const rows = [
    branch("root"),
    branch("child", "root"),
    branch("grandchild", "child"),
    { ...branch("delegation-only"), parent_session_id: "root" },
    branch("another-section", "root"),
    branch("hidden-path-child", "filtered-out-parent"),
  ];
  const sections = new Map([
    ["root", "sessions"],
    ["child", "sessions"],
    ["grandchild", "sessions"],
    ["another-section", "pinned"],
  ]);
  expect(branchDescendants(rows, "root", sections).map((row) => row.id)).toEqual([
    "child",
    "grandchild",
  ]);
  expect(branchDescendants(rows, "root", sections, 2).map((row) => row.id)).toEqual(["child"]);
  expect(
    branchDescendants(
      rows.filter((row) => row.id !== "child"),
      "root",
      sections,
    ),
  ).toEqual([]);
  expect(
    branchDescendants([branch("root", "grandchild"), ...rows.slice(1)], "root", sections),
  ).toHaveLength(2);
});
// TRIUNE-FULL-AUDIT-591ba06d88666d
it.skip("walks four levels in visible order and retains unreachable ancestors as orphans", () => {
  const rows = [
    branch("root"),
    branch("one", "root"),
    branch("two", "one"),
    branch("three", "two"),
    branch("four", "three"),
    branch("orphan", "private"),
  ];
  expect(branchRoots(rows).map((row) => row.id)).toEqual(["root", "orphan"]);
  expect(
    visibleBranchRows(rows, rows, new Set(["root", "one", "two", "three"])).map((row) => row.id),
  ).toEqual(["root", "one", "two", "three", "four", "orphan"]);
  expect(visibleBranchRows(rows, rows, new Set(["root", "three"])).map((row) => row.id)).toEqual([
    "root",
    "one",
    "orphan",
  ]);
});
// TRIUNE-FULL-AUDIT-31fd2ab8aade3d
it.skip("uses explicit branch provenance, never delegation labels or titles, and bounds cycles", () => {
  const row = {
    ...branch("child", "branch-source"),
    parent_session_id: "delegator",
    title: "Side chat",
  };
  expect(branchSource(row)).toBe("branch-source");
  const withoutBranch: BranchConversation = { ...row, branch: null };
  expect(branchSource(withoutBranch)).toBeUndefined();
  const cycle = [branch("a", "b"), branch("b", "a")];
  expect(visibleBranchRows(cycle, cycle, new Set(["a", "b"])).map((item) => item.id)).toEqual([
    "a",
    "b",
  ]);
});

// TRIUNE-FULL-AUDIT-d4036272384c26
it.skip("counts all unique descendants, including collapsed grandchildren, and excludes each parent", () => {
  const rows = [
    branch("root"),
    branch("a", "root"),
    branch("b", "root"),
    branch("c", "a"),
    branch("d", "a"),
    branch("e", "b"),
    branch("e", "b"),
  ];
  expect(Object.fromEntries(branchDescendantCounts(rows))).toEqual({
    root: 5,
    a: 2,
    b: 1,
    c: 0,
    d: 0,
    e: 0,
  });
  // Filtering removes edges as well as rows; inaccessible ancestors are never reconstructed.
  expect(Object.fromEntries(branchDescendantCounts(rows.filter((row) => row.id !== "a")))).toEqual({
    root: 2,
    b: 1,
    c: 0,
    d: 0,
    e: 0,
  });
});

// TRIUNE-FULL-AUDIT-4f4d5512f22896
it.skip("bounds cycles, self-links and duplicates without dropping attached descendant trees", () => {
  const rows = [
    branch("a", "b"),
    branch("b", "a"),
    branch("c", "a"),
    branch("d", "c"),
    branch("self", "self"),
    branch("a", "b"),
  ];
  expect(Object.fromEntries(branchDescendantCounts(rows))).toEqual({
    a: 3,
    b: 3,
    c: 1,
    d: 0,
    self: 0,
  });
});

// TRIUNE-FULL-AUDIT-a80f1e4dbdfdc5
it.skip("counts deep graphs without recursive stack limits", () => {
  const rows = Array.from({ length: 10000 }, (_, index) =>
    branch(String(index), index ? String(index - 1) : undefined),
  );
  const counts = branchDescendantCounts(rows);
  expect(counts.get("0")).toBe(9999);
  expect(counts.get("9999")).toBe(0);
  const sections = branchSectionAssignments(rows, new Map([["0", "project:alpha"]]));
  expect(sections.get("9999")).toBe("project:alpha");
});

// TRIUNE-FULL-AUDIT-2a582d948f4e48
it.skip("inherits presentation through a project parent without changing child membership", () => {
  const rows = [
    { ...branch("root"), project_id: "alpha" },
    branch("child", "root"),
    branch("grandchild", "child"),
    branch("orphan", "inaccessible"),
  ];
  const before = structuredClone(rows);
  const sections = branchSectionAssignments(rows, new Map([["root", "project:alpha"]]));
  expect(Object.fromEntries(sections)).toEqual({
    root: "project:alpha",
    child: "project:alpha",
    grandchild: "project:alpha",
  });
  const sessions = rows.filter((row) => !sections.has(row.id));
  expect(branchRoots(sessions).map((row) => row.id)).toEqual(["orphan"]);
  expect(visibleBranchRows([rows[0]], rows, new Set(["root", "child"]), sections)).toEqual(
    rows.slice(0, 3),
  );
  expect(rows).toEqual(before);
});

// TRIUNE-FULL-AUDIT-c128f0a9ca793a
it.skip.each(["pinned", "project:beta"])(
  "keeps an explicit %s child and its descendants out of the parent's section",
  (destination) => {
    const rows = [branch("root"), branch("child", "root"), branch("grandchild", "child")];
    const sections = branchSectionAssignments(
      rows,
      new Map([
        ["root", "project:alpha"],
        ["child", destination],
      ]),
    );
    expect(sections.get("grandchild")).toBe(destination);
    expect(visibleBranchRows([rows[0]], rows, new Set(["root", "child"]), sections)).toEqual([
      rows[0],
    ]);
    expect(visibleBranchRows(rows.slice(1), rows, new Set(["child"]), sections)).toEqual(
      rows.slice(1),
    );
    expect(Object.fromEntries(branchDescendantCounts(rows, sections))).toEqual({
      root: 0,
      child: 1,
      grandchild: 0,
    });
  },
);

// TRIUNE-FULL-AUDIT-396629832758c5
it.skip("retains orphans when filters remove their source and bounds cycles in section assignment", () => {
  const child = branch("child", "filtered-parent");
  const cycle = [branch("a", "b"), branch("b", "a"), branch("c", "a")];
  const rows = [child, ...cycle];
  expect(branchSectionAssignments(rows, new Map()).size).toBe(0);
  expect(visibleBranchRows([child], rows, new Set())).toEqual([child]);
  expect(
    Object.fromEntries(branchSectionAssignments(rows, new Map([["b", "project:alpha"]]))),
  ).toEqual({ b: "project:alpha", a: "project:alpha", c: "project:alpha" });
});
