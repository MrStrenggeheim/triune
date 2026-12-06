import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/** Callers position this frame over the active destination. */
export function DropTargetSurface({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <div {...props} className={cn("pointer-events-none absolute", className)}>
      <div
        aria-hidden="true"
        className="absolute inset-3 rounded-2xl border-2 border-dashed border-ring"
      />
      {children}
    </div>
  );
}
