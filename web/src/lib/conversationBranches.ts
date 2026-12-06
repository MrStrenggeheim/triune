// Modified for Triune.
import type { Conversation, SidebarDescendant } from "@/hooks/useConversations";
import { QUOTE_SUBCHAT_HISTORY_LABEL } from "./inheritedHistory";

export interface ConversationBranch {
  source_conversation_id: string;
  root_conversation_id?: string | null;
  source_item_id?: string | null;
  source_response_id?: string | null;
  inherited_item_count?: number | null;
  inherited_last_item_id?: string | null;
  created_at?: number | null;
  reference_only: boolean;
  recovery: "replay" | "legacy_unknown" | "unavailable";
}
export type BranchConversation = Conversation & { branch?: ConversationBranch | null };
export const SIDEBAR_PARENT_LABEL = "omnigent.sidebar.parent_id";
export const SUBCHAT_PARENT_LABEL = "omnigent.subchat.sidebar_parent_id";
export const SUBCHAT_POLICY_LABEL = "omnigent.subchat.conversation_id";

function normalizeBranchId(id: string): string {
  const bare = id.replace(/^conv_/, "").replaceAll("-", "");
  return /^[0-9a-f]{32}$/i.test(bare) ? bare.toLowerCase() : id;
}

/** Branch provenance is independent of delegation parent/root fields. */
export function branchSource(row: Conversation): string | undefined {
  const source = (row as BranchConversation).branch?.source_conversation_id;
  if (typeof source !== "string" || !source) return undefined;
  const id = normalizeBranchId(source);
  return id === row.id ? undefined : id;
}

export function isSidebarSubchat(row: Conversation): boolean {
  const quoteSource = (row as BranchConversation).branch?.source_item_id;
  return Boolean(
    branchSource(row) &&
    (row.labels?.[SUBCHAT_POLICY_LABEL] === row.id ||
      row.labels?.["omnigent.side_chat"] === "1" ||
      row.labels?.["omnigent.side_chat.source_id"] ||
      (quoteSource && row.labels?.[QUOTE_SUBCHAT_HISTORY_LABEL] === quoteSource) ||
      row.parent_session_id),
  );
}

/** Sidebar placement can change without changing the referenced source. */
export function branchParent(row: Conversation, explicitOnly = false): string | undefined {
  const placement = !row.parent_session_id ? row.labels?.[SIDEBAR_PARENT_LABEL] : undefined;
  if (placement === undefined && !isSidebarSubchat(row)) return undefined;
  const rawParent =
    placement ??
    row.labels?.[SUBCHAT_PARENT_LABEL] ??
    (explicitOnly ? undefined : branchSource(row));
  const parent = rawParent ? normalizeBranchId(rawParent) : undefined;
  return parent && parent !== row.id ? parent : undefined;
}

/** Inherit presentation only; explicit pins/projects never change saved membership. */
export function branchSectionAssignments(
  rows: readonly Conversation[],
  explicitSections: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const sections = new Map(explicitSections);
  for (const row of rows) {
    const parent = branchParent(row, true);
    if (
      parent &&
      byId.has(parent) &&
      (sections.get(row.id) !== "pinned" || row.labels?.[SIDEBAR_PARENT_LABEL])
    )
      sections.delete(row.id);
  }
  const resolved = new Set(sections.keys());
  for (const row of rows) {
    const path = new Set<string>();
    let ancestor: Conversation | undefined = row;
    while (ancestor && !resolved.has(ancestor.id) && !path.has(ancestor.id)) {
      path.add(ancestor.id);
      ancestor = byId.get(branchParent(ancestor) ?? "");
    }
    const section = ancestor ? sections.get(ancestor.id) : undefined;
    for (const id of path) {
      resolved.add(id);
      if (section !== undefined) sections.set(id, section);
    }
  }
  return sections;
}

function sectionBranchSource(
  row: Conversation,
  sections?: ReadonlyMap<string, string>,
): string | undefined {
  const source = branchParent(row);
  return source && (!sections || sections.get(row.id) === sections.get(source))
    ? source
    : undefined;
}

/** Keep an orphan visible; never invent an inaccessible ancestor's row or title. */
export function branchRoots(
  rows: readonly Conversation[],
  sections?: ReadonlyMap<string, string>,
): Conversation[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return rows.filter((row) => {
    const source = sectionBranchSource(row, sections);
    if (!source || !byId.has(source)) return true;
    const seen = new Set([row.id]);
    let ancestor: Conversation | undefined = byId.get(source);
    while (ancestor) {
      if (seen.has(ancestor.id)) return true;
      seen.add(ancestor.id);
      ancestor = byId.get(sectionBranchSource(ancestor, sections) ?? "");
    }
    return false;
  });
}
export function branchChildren(
  rows: readonly Conversation[],
  parent: Conversation,
  sections?: ReadonlyMap<string, string>,
): Conversation[] {
  // The merged tree also contains lineage rows and optimistic archive updates.
  return rows.filter(
    (row) =>
      sectionBranchSource(row, sections) === parent.id &&
      Boolean(row.archived) === Boolean(parent.archived),
  );
}

/** The same revealable tree as disclosure, independent of intermediate expansion. */
export function branchDescendants(
  rows: readonly Conversation[],
  parentId: string,
  sections?: ReadonlyMap<string, string>,
  maxDepth = 64,
): Conversation[] {
  const children = new Map<string, Conversation[]>();
  for (const row of rows) {
    const parent = sectionBranchSource(row, sections);
    if (parent) {
      const siblings = children.get(parent) ?? [];
      siblings.push(row);
      children.set(parent, siblings);
    }
  }
  const seen = new Set([parentId]);
  const result: Conversation[] = [];
  let frontier = [parentId];
  for (let depth = 1; depth < maxDepth && frontier.length; depth++) {
    const next: string[] = [];
    for (const parent of frontier) {
      for (const child of children.get(parent) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        result.push(child);
        next.push(child.id);
      }
    }
    frontier = next;
  }
  return result;
}

/** Apply the branch page's visibility filter at every edge of the projected tree. */
export function sidebarDescendantsForScope(
  root: string,
  summary: readonly SidebarDescendant[],
  scope: "all" | "mine" | "shared" | "archived",
  maxDepth: number,
): SidebarDescendant[] {
  const depth = new Map([[root, 0]]);
  return summary.filter((row) => {
    const parentDepth = depth.get(row.parent_id);
    if (parentDepth === undefined || parentDepth + 1 >= maxDepth || depth.has(row.id)) return false;
    if ((scope === "mine" && !row.owned) || (scope === "shared" && row.owned)) return false;
    depth.set(row.id, parentDepth + 1);
    return true;
  });
}

/** Count unique descendants in an authorized, filtered graph, excluding each parent. */
export function branchDescendantCounts(
  rows: readonly Conversation[],
  sections?: ReadonlyMap<string, string>,
): ReadonlyMap<string, number> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const counts = new Map([...byId.keys()].map((id) => [id, 0]));
  const remainingChildren = new Map(counts);
  for (const row of byId.values()) {
    const parent = sectionBranchSource(row, sections);
    if (parent && byId.has(parent))
      remainingChildren.set(parent, remainingChildren.get(parent)! + 1);
  }
  // Fold leaves into parents without recursion, including arbitrarily deep chains.
  const ready = [...byId.keys()].filter((id) => remainingChildren.get(id) === 0);
  for (let index = 0; index < ready.length; index++) {
    const id = ready[index];
    const parent = sectionBranchSource(byId.get(id)!, sections);
    if (!parent || !byId.has(parent)) continue;
    counts.set(parent, counts.get(parent)! + counts.get(id)! + 1);
    const remaining = remainingChildren.get(parent)! - 1;
    remainingChildren.set(parent, remaining);
    if (remaining === 0) ready.push(parent);
  }
  // Every remaining component is a cycle with its attached trees already folded in.
  const visited = new Set<string>();
  for (const start of byId.keys()) {
    if (!remainingChildren.get(start) || visited.has(start)) continue;
    const cycle: string[] = [];
    let id = start;
    while (!visited.has(id)) {
      visited.add(id);
      cycle.push(id);
      id = sectionBranchSource(byId.get(id)!, sections)!;
    }
    const total = cycle.reduce((sum, member) => sum + counts.get(member)! + 1, 0);
    for (const member of cycle) counts.set(member, total - 1);
  }
  return counts;
}
export function visibleBranchRows(
  roots: readonly Conversation[],
  rows: readonly Conversation[],
  expanded: ReadonlySet<string>,
  sections?: ReadonlyMap<string, string>,
): Conversation[] {
  const result: Conversation[] = [];
  const visited = new Set<string>();
  function visit(row: Conversation) {
    if (visited.has(row.id)) return;
    visited.add(row.id);
    result.push(row);
    if (expanded.has(row.id)) for (const child of branchChildren(rows, row, sections)) visit(child);
  }
  for (const row of branchRoots(roots, sections)) visit(row);
  return result;
}
