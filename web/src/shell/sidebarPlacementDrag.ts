// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { KeyboardCoordinateGetter } from "@dnd-kit/core";
import { branchDescendants, branchParent, isSidebarSubchat } from "@/lib/conversationBranches";
import type { Conversation } from "@/hooks/useConversations";
import { type SidebarDropTarget, isOwnedByViewer } from "./sidebarNav";

export interface SidebarPlacementTarget {
  type: "subchat-placement";
  parentId: string | null;
}

export const TOP_LEVEL_DROP_ID = "subchat-placement:top-level";
export const PLACEMENT_ROW_DROP_PREFIX = "subchat-placement:row:";

export function placementParent(row: Conversation, viewerId: string | null) {
  if (
    !isOwnedByViewer(row, viewerId) ||
    row.archived ||
    row.provisional ||
    row.parent_session_id ||
    !isSidebarSubchat(row)
  )
    return undefined;
  return branchParent(row) ?? null;
}

export function placementTargetIds(
  rows: readonly Conversation[],
  sourceId: string,
  parentId: string | null,
  viewerId: string | null,
) {
  const excluded = new Set(
    branchDescendants(rows, sourceId, undefined, Infinity).map((row) => row.id),
  );
  return new Set(
    rows
      .filter(
        (row) =>
          row.id !== sourceId &&
          row.id !== parentId &&
          !excluded.has(row.id) &&
          !row.archived &&
          !row.provisional &&
          !row.parent_session_id &&
          isOwnedByViewer(row, viewerId),
      )
      .map((row) => row.id),
  );
}

type KeyboardDropTarget = SidebarPlacementTarget | NonNullable<SidebarDropTarget>;

export function selectKeyboardPlacementTarget(
  event: Parameters<KeyboardCoordinateGetter>[0],
  { context }: Parameters<KeyboardCoordinateGetter>[1],
  selectedId: string | null,
  canDrop: (target: KeyboardDropTarget) => boolean,
  select: (id: string) => void,
) {
  if (event.code !== "ArrowUp" && event.code !== "ArrowDown") return;
  event.preventDefault();
  const direction = event.code === "ArrowUp" ? -1 : 1;
  const originNode =
    (selectedId ? context.droppableContainers.get(selectedId)?.node.current : null) ??
    context.activeNode;
  const origin = originNode?.getBoundingClientRect();
  if (!origin) return;
  const center = origin.top + origin.height / 2;
  const next = context.droppableContainers
    .getEnabled()
    .flatMap((container) => {
      const target = container.data.current;
      const node = container.node.current;
      if (
        !["subchat-placement", "project", "pin-order", "pin", "ungroup"].includes(target?.type) ||
        !node ||
        !canDrop(target as KeyboardDropTarget)
      )
        return [];
      const rect = node.getBoundingClientRect();
      const distance = direction * (rect.top + rect.height / 2 - center);
      return distance > 0 ? [{ id: String(container.id), node, distance }] : [];
    })
    .sort((left, right) => left.distance - right.distance)[0];
  if (!next) return;
  select(next.id);
  next.node.scrollIntoView?.({ block: "nearest" });
}
