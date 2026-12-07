import { DragOverlay } from "@dnd-kit/core";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";

/** The sensor transform keeps the original grab point on the moving face. */
export function DragSourceOverlay({
  children,
  container,
  style,
}: {
  children: ReactNode;
  container: Element;
  style?: CSSProperties;
}) {
  return createPortal(
    <DragOverlay dropAnimation={null} transition="none" style={{ ...style, pointerEvents: "none" }}>
      {children}
    </DragOverlay>,
    container,
  );
}
