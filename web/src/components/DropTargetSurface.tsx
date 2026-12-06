import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export type DropTargetAppearance = "surface" | "outline";

/** Callers position this frame over the active destination. */
export function DropTargetSurface({
  appearance = "surface",
  edge = "left",
  className,
  children,
  ...props
}: ComponentProps<"div"> & {
  appearance?: DropTargetAppearance | "folder" | "insertion";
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

  const folder = appearance === "folder";
  return (
    <div
      {...props}
      data-drop-feedback={appearance}
      className={cn(
        "pointer-events-none absolute transition-opacity animate-in fade-in-0 duration-150 motion-reduce:animate-none",
        folder && "inset-0 rounded-[inherit]",
        className,
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          "absolute border-2 border-dashed border-ring",
          folder ? "inset-0 rounded-[inherit]" : "inset-3 rounded-2xl",
          appearance === "surface" &&
            "overflow-hidden before:absolute before:inset-0 before:bg-background/60 before:backdrop-blur-[2px]",
        )}
      />
      {children}
    </div>
  );
}
