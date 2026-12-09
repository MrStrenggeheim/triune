// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";
import "./workspace-control-header.css";

type WorkspaceControlHeaderProps = ComponentPropsWithoutRef<"div"> & {
  bordered?: boolean;
};

export const WorkspaceControlHeader = forwardRef<HTMLDivElement, WorkspaceControlHeaderProps>(
  function WorkspaceControlHeader({ bordered = true, className, ...props }, ref) {
    return (
      <div
        ref={ref}
        data-slot="workspace-control-header"
        className={cn(
          "workspace-control-header flex min-w-0 items-center gap-1.5 px-2 pointer-coarse:min-h-11!",
          // Paint the touch divider inside the row so all 44px remain clickable.
          bordered &&
            "border-b border-border pointer-coarse:border-b-0 pointer-coarse:inset-shadow-[0_-1px_var(--border)]",
          className,
        )}
        {...props}
      />
    );
  },
);
