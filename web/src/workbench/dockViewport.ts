// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { createContext } from "react";
import { terminalLayoutGeometry } from "@/lib/terminalSplitLayout";
import type { DockLayout, DockPlacement, DockPreset, SplitEdge } from "./dockLayout";

export const COMPACT_DOCK_WIDTH = 640;
const MIN_PANE_WIDTH = 300;
export const MIN_ROW_HEIGHT = 280;

export interface DockViewport {
  width: number;
  height: number;
}

/** Outside a dock, preserve the existing side-opening action. */
export const SplitDirection = createContext<"right" | "bottom" | null>("right");

export function dockPresetsFor(layout: DockLayout, size: DockViewport): DockPreset[] {
  const result: DockPreset[] = [];
  if (layout.panes.length > 1) result.push("single");
  const columns = size.width > COMPACT_DOCK_WIDTH;
  const rows = size.height >= 2 * MIN_ROW_HEIGHT;
  if (columns) {
    result.push("columns");
    if (size.width >= 3 * MIN_PANE_WIDTH) result.push("thirds");
  }
  if (rows && (columns || !isStacked(layout))) result.push("rows");
  if (columns && rows) result.push("grid");
  return result;
}

export function isStacked(layout: DockLayout): boolean {
  return (
    layout.panes.length === 2 &&
    !!layout.tree &&
    typeof layout.tree !== "string" &&
    layout.tree.axis === "rows"
  );
}

export function collapseDock(layout: DockLayout, size: DockViewport): boolean {
  if (isStacked(layout)) return size.height < 2 * MIN_ROW_HEIGHT;
  return size.width <= COMPACT_DOCK_WIDTH;
}

export function splitEdges(layout: DockLayout, size: DockViewport, paneId: string): SplitEdge[] {
  if (!layout.tree) return [];
  if (size.width <= COMPACT_DOCK_WIDTH)
    return layout.panes.length === 1 && size.height >= 2 * MIN_ROW_HEIGHT ? ["bottom"] : [];
  if (collapseDock(layout, size)) return [];
  const rect = terminalLayoutGeometry(layout.tree).panes.find((pane) => pane.key === paneId);
  if (!rect) return [];
  const edges: SplitEdge[] = [];
  if ((size.width * rect.width) / 100 >= 2 * MIN_PANE_WIDTH) edges.push("left", "right");
  if ((size.height * rect.height) / 100 >= 2 * MIN_ROW_HEIGHT) edges.push("top", "bottom");
  return edges;
}

/** Implicit phone opens use tabs. Only a deliberate split creates a second row. */
export function fitPlacement(
  layout: DockLayout,
  size: DockViewport | undefined,
  placement: DockPlacement,
  explicit = false,
): DockPlacement {
  if (!size || !placement.edge || layout.tree === null) return placement;
  const paneId = placement.paneId ?? layout.focusedPaneId;
  if (!paneId) return {};
  const edges = splitEdges(layout, size, paneId);
  if (size.width <= COMPACT_DOCK_WIDTH)
    return explicit && edges.includes("bottom") ? { ...placement, edge: "bottom" } : { paneId };
  if (
    explicit &&
    placement.edge === "right" &&
    !edges.includes("right") &&
    edges.includes("bottom")
  )
    return { ...placement, edge: "bottom" };
  return edges.includes(placement.edge) ? placement : { paneId };
}
