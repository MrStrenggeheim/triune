import { createContext, type RefObject } from "react";

export interface SidebarDockSource {
  id: string;
  title: string;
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
