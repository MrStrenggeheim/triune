// Drop cue for a file drag, portalled into the drop target so it covers exactly
// the region that accepts the drop. pointer-events-none keeps it out of the way.

import { createPortal } from "react-dom";
import { DropTargetSurface } from "@/components/DropTargetSurface";
import { cn } from "@/lib/utils";

export function FileDropOverlay({
  active,
  container,
  label = "Drop files here",
  appearance = "surface",
}: {
  active: boolean;
  container: HTMLElement | null;
  label?: string;
  /** Outline keeps nested drop targets visible, such as folders in Explorer. */
  appearance?: "surface" | "outline";
}) {
  if (!active || !container) return null;
  return createPortal(
    <DropTargetSurface
      className={cn(
        "inset-0 z-40 flex justify-center animate-in fade-in-0 duration-150 motion-reduce:animate-none",
        appearance === "surface"
          ? "items-center bg-background/60 backdrop-blur-[2px]"
          : "items-end pb-5",
      )}
      data-testid="file-drop-overlay"
    >
      <span className="max-w-[calc(100%-3rem)] truncate rounded-full border border-border bg-card px-4 py-2 text-ui font-medium text-ring shadow-composer">
        {label}
      </span>
    </DropTargetSurface>,
    container,
  );
}
