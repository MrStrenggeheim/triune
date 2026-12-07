import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export type DropTargetAppearance = "surface" | "outline";

const borderGeometry = {
  surface: "inset-3 rounded-2xl",
  outline: "inset-3 rounded-2xl",
  view: "inset-0 rounded-2xl",
  folder: "inset-0 rounded-md",
  "sidebar-session": "inset-0 rounded-[var(--radius-otto-button)]",
  "sidebar-section": "inset-0 rounded-[var(--radius-otto-sm)]",
};

/** Callers position this frame over the active destination. */
export function DropTargetSurface({
  appearance = "surface",
  edge = "left",
  className,
  children,
  ...props
}: ComponentProps<"div"> & {
  appearance?: keyof typeof borderGeometry | "insertion";
  edge?: "left" | "right" | "top" | "bottom";
}) {
  if (appearance === "insertion")
    return (
      <div
        {...props}
        data-drop-feedback="insertion"
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute z-[3] bg-primary",
          {
            left: "inset-y-1 left-0 w-[3px]",
            right: "inset-y-1 right-0 w-[3px]",
            top: "inset-x-1 top-0 h-[3px]",
            bottom: "inset-x-1 bottom-0 h-[3px]",
          }[edge],
          className,
        )}
      />
    );

  const fullBounds = appearance !== "surface" && appearance !== "outline";
  return (
    <div
      {...props}
      data-drop-feedback={appearance}
      className={cn(
        "pointer-events-none absolute transition-opacity animate-in fade-in-0 duration-150 motion-reduce:animate-none",
        fullBounds && "inset-0",
        className,
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          "absolute border-2 border-dashed border-ring",
          borderGeometry[appearance],
          appearance === "surface" &&
            "overflow-hidden before:absolute before:inset-0 before:bg-background/60 before:backdrop-blur-[2px]",
        )}
      />
      {children}
    </div>
  );
}
