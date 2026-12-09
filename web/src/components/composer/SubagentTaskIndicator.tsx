import { useConversationChatVisible } from "@/workbench/ScopedChatStore";
// Modified for Triune.

import { useEffect, useRef, useState } from "react";
import { BotIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ComposerShelfButton } from "./ComposerShelfButton";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useChildSessions, type ChildSessionInfo } from "@/hooks/useChildSessions";
import { useLocation, useNavigate } from "@/lib/routing";
import { sessionNavigationSearch } from "@/lib/sessionNavigation";
import { cn } from "@/lib/utils";
import { childStatus } from "@/shell/subagentStatus";
import { useWorkbenchActions } from "@/workbench/WorkbenchContext";
import { AgentResourceRow } from "@/shell/ChatActivityPanel";
import { interrupt } from "@/lib/sessionsApi";
import { useAgentPresentation } from "@/hooks/useAgentPresentation";
import {
  COMPOSER_COLLAPSED_LABEL_CLASS,
  COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS,
} from "./ChatComposer";

/**
 * Direct-child attention tally beside the composer's model selector and
 * the background-task tally: a bot icon + count badge toggling a popover
 * listing each active, parked, disconnected, or errored child. Descendant
 * hierarchy remains in the Agents rail. Mirrors ``BackgroundTaskIndicator``
 * so the two counts read as one family (background shells + delegated agents).
 */

type IndicatorState = "active" | "parked" | "quiet" | "error";

interface IndicatorChild {
  child: ChildSessionInfo;
  state: IndicatorState;
  statusLabel: string;
}

export function indicatorChild(child: ChildSessionInfo): IndicatorChild | null {
  const status = childStatus(child);
  if (status.activity === "launching" || status.activity === "working") {
    return { child, state: "active", statusLabel: status.label };
  }
  if (status.activity === "awaiting") {
    return { child, state: "parked", statusLabel: status.label };
  }
  if (status.activity === "disconnected") {
    return { child, state: "quiet", statusLabel: status.label };
  }
  if (
    status.activity === "failed" &&
    !(child.failure_dispatch_id && child.failure_report_confirmed)
  ) {
    return { child, state: "error", statusLabel: status.label };
  }
  return null;
}

function statusCounts(items: IndicatorChild[]): string[] {
  const active = items.filter((item) => item.state === "active").length;
  const parked = items.filter((item) => item.state === "parked").length;
  const quiet = items.filter(
    (item) => item.state === "quiet" && !item.child.statusUnavailable,
  ).length;
  const unavailable = items.filter((item) => item.child.statusUnavailable).length;
  const errors = items.filter((item) => item.state === "error").length;
  return [
    active > 0 ? `${active} active` : null,
    parked > 0 ? `${parked} needs response` : null,
    quiet > 0 ? `${quiet} disconnected` : null,
    unavailable > 0 ? `${unavailable} unavailable` : null,
    errors > 0 ? `${errors} failed` : null,
  ].filter((part): part is string => part !== null);
}

function SubagentNavigationRow({
  item: { child },
  conversationId,
  onNavigate,
}: {
  item: IndicatorChild;
  conversationId: string;
  onNavigate: () => void;
}) {
  const search = sessionNavigationSearch(useLocation().search);
  const navigate = useNavigate();
  const workbench = useWorkbenchActions();
  const display = useAgentPresentation(child.id, conversationId, { child });
  return (
    <li>
      <AgentResourceRow
        child={child}
        conversationId={conversationId}
        href={`/c/${encodeURIComponent(child.id)}${search ? `?${search.replace(/^\?/, "")}` : ""}`}
        onOpen={() => {
          onNavigate();
          if (workbench)
            workbench.openView(
              { kind: "conversation", conversationId: child.id, title: display.name },
              { beside: true },
            );
          else navigate({ pathname: `/c/${child.id}`, search });
        }}
        onStopAgent={async (target) => {
          await interrupt(target.id);
        }}
      />
    </li>
  );
}

export function SubagentTaskIndicator({
  conversationId,
  shelf = false,
}: {
  conversationId: string | null;
  shelf?: boolean;
}) {
  const chatVisible = useConversationChatVisible();
  const { children } = useChildSessions(conversationId, { enabled: chatVisible, reconcile: true });
  const items = children
    .map(indicatorChild)
    .filter((item): item is IndicatorChild => item !== null);
  const count = items.length;

  const [open, setOpen] = useState(false);
  // Why the popover closed last; only a session switch suppresses Radix's
  // close-autofocus, so ordinary Escape/outside closes keep restoring the
  // trigger. Mirrors BackgroundTaskIndicator so the switch effect can stay
  // free of an `open` dependency.
  const closeReasonRef = useRef<"session-change" | null>(null);
  const openRef = useRef(false);
  useEffect(() => {
    openRef.current = open;
  }, [open]);

  // An empty active list closes the popover; closing here (not only via the
  // null render below) keeps it from re-opening if a sub-agent later goes
  // busy again, and never moves focus itself.
  useEffect(() => {
    if (count <= 0) setOpen(false);
  }, [count]);
  // The tally is session-local: a conversation switch starts closed. Flag the
  // reason so the close never yanks focus to the new session's trigger.
  useEffect(() => {
    if (openRef.current) closeReasonRef.current = "session-change";
    setOpen(false);
  }, [conversationId]);

  const handleOpenChange = (next: boolean) => {
    if (next) closeReasonRef.current = null;
    setOpen(next);
  };

  if (count <= 0) return null;

  const counts = statusCounts(items);
  const countLabel = `${count} sub-agent${count === 1 ? "" : "s"}: ${counts.join(", ")}`;
  const Trigger = shelf ? ComposerShelfButton : Button;
  const triggerState: IndicatorState = items.some((item) => item.state === "error")
    ? "error"
    : items.some((item) => item.state === "parked")
      ? "parked"
      : items.some((item) => item.state === "active")
        ? "active"
        : "quiet";

  return (
    <>
      {/* Polite tally so count changes are announced with the popover closed. */}
      <span role="status" className="sr-only">
        {countLabel}
      </span>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <Trigger
            type="button"
            variant="ghost"
            size="xs"
            data-testid="subagent-task-pill"
            data-state={triggerState}
            aria-label={countLabel}
            className={cn(
              "shrink-0 gap-1 px-1 font-normal tabular-nums md:px-2",
              triggerState === "error" &&
                (shelf
                  ? "text-destructive! [&_svg]:text-destructive!"
                  : "text-destructive hover:text-destructive"),
              triggerState === "parked" &&
                (shelf ? "text-warning! [&_svg]:text-warning!" : "text-warning hover:text-warning"),
            )}
          >
            <BotIcon className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            {shelf && (
              <span
                data-workspace-collapse-label=""
                className={COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS}
              >
                Agents
              </span>
            )}
            <span className={shelf ? undefined : COMPOSER_COLLAPSED_LABEL_CLASS}>
              {shelf ? count : counts.join(" · ")}
            </span>
          </Trigger>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="end"
          collisionPadding={8}
          aria-label={countLabel}
          onCloseAutoFocus={(event) => {
            if (closeReasonRef.current === "session-change") {
              // Closed by a conversation switch, not a user gesture: never
              // move focus to the new session's trigger.
              event.preventDefault();
              closeReasonRef.current = null;
            }
          }}
          className="resource-popup max-h-[min(24rem,var(--radix-popover-content-available-height))] w-[min(25rem,calc(100vw-2rem))] overflow-y-auto"
        >
          <ul className="density-list flex flex-col">
            {items.map((item) => (
              <SubagentNavigationRow
                key={item.child.id}
                item={item}
                conversationId={conversationId!}
                onNavigate={() => setOpen(false)}
              />
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </>
  );
}
