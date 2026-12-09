import { WorkbenchViewIcon } from "@/workbench/viewIcons";

/** A compact chat pane, using the dock's real title icon and active-tab treatment. */
export function SidebarChatPaneFace({ title }: { title: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-full flex-col overflow-hidden rounded-[var(--radius-otto-button)] border border-border bg-background text-foreground"
    >
      <span className="flex h-7 min-w-0 shrink-0 items-center gap-1 border-b-2 border-primary bg-[var(--workspace-content)] px-1 text-ui font-normal">
        <WorkbenchViewIcon kind="conversation" />
        <span className="dock-tab-label">{title}</span>
      </span>
      <span className="flex flex-1 flex-col gap-1.5 p-2">
        <span className="h-2 w-3/5 self-end rounded-sm bg-muted" />
        <span className="h-0.5 w-4/5 rounded bg-muted-foreground/30" />
        <span className="h-0.5 w-1/2 rounded bg-muted-foreground/30" />
      </span>
    </span>
  );
}
