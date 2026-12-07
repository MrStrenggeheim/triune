import { createContext, type RefObject } from "react";

export type SidebarDockFace =
  | { kind: "pane" }
  | { kind: "tab"; copy: HTMLElement; width: number; height: number; headerHeight: string }
  | null;

export interface SidebarDockSource {
  id: string;
  title: string;
  present?: (face: SidebarDockFace) => void;
}

export interface SidebarDockPoint {
  x: number;
  y: number;
}

/** The sidebar owns the gesture; only the visible dock resolves and commits placement. */
export interface SidebarDockDragBridge {
  preview: (source: SidebarDockSource, point: SidebarDockPoint) => boolean;
  drop: (source: SidebarDockSource, point: SidebarDockPoint) => boolean;
  clear: () => void;
}

export const SidebarDockDragContext = createContext<RefObject<SidebarDockDragBridge | null> | null>(
  null,
);
