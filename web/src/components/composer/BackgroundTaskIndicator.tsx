import { ContentSkeleton } from "@/components/ui/loading";
// Modified for Triune.

import { useEffect, useMemo, useRef, useState } from "react";
import { SquareTerminalIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ComposerShelfButton } from "./ComposerShelfButton";
import { useNotificationNotice } from "@/hooks/useNotificationNotice";
import { shellResourceErrorMessage } from "@/lib/shellResourceError";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useSessionShellResources, mergeShellResources } from "@/hooks/useSessionShellResources";
import type { BackgroundTaskInfo } from "@/lib/types";
import { useConversationChatVisible, useConversationChatStore } from "@/workbench/ScopedChatStore";
import { ShellResourceRow, shellFocusId } from "@/shell/ChatActivityPanel";
import {
  COMPOSER_COLLAPSED_LABEL_CLASS,
  COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS,
} from "./ChatComposer";

/** Running shells and monitors, independent of foreground work; the count is authoritative. */
export function BackgroundTaskIndicator({ shelf = false }: { shelf?: boolean }) {
  const useChatStore = useConversationChatStore();
  const bgCount = useChatStore((s) => s.backgroundTaskCount);
  const bgTasks = useChatStore((s) => s.backgroundTasks);
  const conversationId = useChatStore((s) => s.conversationId);
  const [open, setOpen] = useState(false);
  const visible = useConversationChatVisible();
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Escape returns to the trigger. Navigation leaves focus with the destination.
  const closeReasonRef = useRef<"session-change" | "navigation" | "escape" | null>(null);

  // An explicit zero closes the popover; closing here (not only via the null
  // render below) keeps it from re-opening if the count later recovers, and
  // never moves focus itself.
  useEffect(() => {
    if (bgCount <= 0) setOpen(false);
  }, [bgCount]);
  // The tally is session-local: a conversation switch starts closed. Flag the
  // reason so the close never yanks focus to the new session's trigger.
  useEffect(() => {
    closeReasonRef.current = "session-change";
    setOpen(false);
  }, [conversationId]);

  const handleOpenChange = (next: boolean) => {
    // A fresh open consumes any stale close reason, so the next ordinary
    // close restores focus normally.
    if (next) closeReasonRef.current = null;
    setOpen(next);
  };

  if (bgCount <= 0) return null;

  const countLabel = `${bgCount} background task${bgCount === 1 ? "" : "s"}`;
  const Trigger = shelf ? ComposerShelfButton : Button;
  // The count is authoritative in both directions: an over-long detail list
  // is clamped, a short one is acknowledged as partially unavailable.

  return (
    <>
      {/* Polite tally so count changes are announced with the popover
          closed, replacing the old pill's role="status". */}
      <span role="status" className="sr-only">
        {countLabel} still running
      </span>
      <Popover modal={false} open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <Trigger
            ref={triggerRef}
            type="button"
            variant="ghost"
            size="xs"
            data-testid="background-task-pill"
            aria-label={`${countLabel} still running`}
            className="shrink-0 gap-1 px-1 font-normal tabular-nums text-muted-foreground md:px-2"
          >
            <SquareTerminalIcon className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            {shelf && (
              <span
                data-workspace-collapse-label=""
                className={COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS}
              >
                Shells
              </span>
            )}
            <span className={shelf ? undefined : COMPOSER_COLLAPSED_LABEL_CLASS}>{bgCount}</span>
          </Trigger>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="end"
          collisionPadding={8}
          aria-label={countLabel}
          onEscapeKeyDown={() => {
            if (open) closeReasonRef.current = "escape";
          }}
          onInteractOutside={() => {
            // A later outside interaction owns focus, including during the exit animation.
            if (closeReasonRef.current === "escape") closeReasonRef.current = null;
          }}
          onCloseAutoFocus={(event) => {
            if (
              closeReasonRef.current === "session-change" ||
              closeReasonRef.current === "navigation"
            ) {
              event.preventDefault();
            } else if (closeReasonRef.current === "escape") {
              // A rapid reopen can retain Radix's previous outside-click state.
              event.preventDefault();
              triggerRef.current?.focus();
            }
            closeReasonRef.current = null;
          }}
          className="resource-popup max-h-[min(24rem,var(--radix-popover-content-available-height))] w-[min(25rem,calc(100vw-2rem))] overflow-y-auto"
        >
          <BackgroundTasksList
            conversationId={conversationId}
            reported={bgTasks}
            count={bgCount}
            active={open && visible}
            onShowInOrchestration={() => {
              closeReasonRef.current = "navigation";
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
    </>
  );
}

function BackgroundTasksList({
  conversationId,
  reported,
  count,
  active,
  onShowInOrchestration,
}: {
  conversationId: string | null;
  reported: BackgroundTaskInfo[];
  count: number;
  active: boolean;
  onShowInOrchestration: () => void;
}) {
  const resources = useSessionShellResources(conversationId, { enabled: active });
  const { error: resourceError, refetch: refetchResources } = resources;
  const tasks = mergeShellResources(
    reported,
    resources.data?.data ?? [],
    count,
    active && !resources.error && resources.data !== undefined,
  );
  const undetailed = count - tasks.length;
  const notice = useMemo(
    () =>
      active && resourceError
        ? {
            title: "Could not refresh shell history",
            description: shellResourceErrorMessage(resourceError),
            type: "error" as const,
            action: { label: "Retry", onClick: () => void refetchResources() },
          }
        : null,
    [active, resourceError, refetchResources],
  );
  useNotificationNotice(`shell-popup:${conversationId}`, notice);
  return (
    <>
      {tasks.length ? (
        <ul className="density-list flex flex-col">
          {tasks.map((task, index) => (
            <li key={shellFocusId(task) ?? task.id ?? index}>
              <ShellResourceRow
                task={task}
                conversationId={conversationId ?? ""}
                onShowInOrchestration={onShowInOrchestration}
                allowStop={active && !resources.error && resources.data !== undefined}
              />
            </li>
          ))}
        </ul>
      ) : resources.isLoading ? (
        <ContentSkeleton label="Loading shell details…" rows={3} />
      ) : (
        <p className="density-row text-sm text-muted-foreground">
          {count} background task{count === 1 ? "" : "s"} — details unavailable
        </p>
      )}
      {tasks.length > 0 && undetailed > 0 && (
        <p className="density-row border-t border-border/60 text-sm text-muted-foreground">
          +{undetailed} more — details unavailable
        </p>
      )}
    </>
  );
}
