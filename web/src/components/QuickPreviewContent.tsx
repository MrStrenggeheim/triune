// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { ReactNode } from "react";
import { CloseButton } from "./CloseButton";
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

/** Modal surface for expanded inline content. */
export function QuickPreviewContent({
  title,
  description,
  actions,
  expanded = false,
  children,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  expanded?: boolean;
  children: ReactNode;
}) {
  return (
    <DialogContent
      className={`flex max-h-[90dvh] w-[calc(100vw-1rem)] flex-col overflow-hidden ${
        expanded ? "h-[90dvh] max-w-none sm:max-w-none" : "max-w-4xl sm:max-w-4xl"
      }`}
      showCloseButton={false}
      {...(description == null && { "aria-describedby": undefined })}
    >
      <DialogHeader>
        <header className="flex min-w-0 flex-wrap items-center gap-x-2">
          <div className="min-w-0 flex-[1_1_10ch] text-left">
            <DialogTitle className="wrap-anywhere pr-0">{title}</DialogTitle>
            {description != null && (
              <DialogDescription className="truncate">{description}</DialogDescription>
            )}
          </div>
          <div className="ml-auto flex max-w-full flex-wrap items-center gap-1">
            {actions}
            <DialogClose asChild>
              <CloseButton aria-label={expanded ? "Exit fullscreen" : "Close"} />
            </DialogClose>
          </div>
        </header>
      </DialogHeader>
      <div className={expanded ? "flex min-h-0 flex-1 flex-col" : "min-h-0 overflow-auto"}>
        {children}
      </div>
    </DialogContent>
  );
}
