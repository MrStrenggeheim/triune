// Modified for Triune.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { CheckIcon, MonitorIcon, PlusIcon, XIcon } from "lucide-react";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { Button } from "@/components/ui/button";
import { MenuItem } from "@/components/ui/menu-item";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useHosts, type Host } from "@/hooks/useHosts";
import { useRecentWorkspaces } from "@/hooks/useRecentWorkspaces";
import { cn } from "@/lib/utils";
import { ConnectHostDialog, ConnectHostDialogContent } from "./ConnectHostInstructions";
import {
  WorkspacePicker,
  isNavigablePath,
  type WorkspacePickerHandle,
  type WorkspaceWorktreeDraft,
} from "./WorkspacePicker";

export interface WorkspaceSelection {
  hostId: string | null;
  path: string;
  worktree?: WorkspaceWorktreeDraft;
}

export type WorkspaceSelectionHandler = (
  selection: WorkspaceSelection,
) => void | boolean | Promise<void | boolean>;

export const WORKSPACE_HOST_ROW_CLASS_NAME =
  "density-row hover:bg-[var(--workspace-content)] disabled:cursor-default";

export interface WorkspaceSelectionDialogProps {
  open: boolean;
  /** The control that opened this instance, when opened by a user. */
  returnFocusTo?: HTMLButtonElement | null;
  connectOnly?: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string | null;
  initialPath?: string;
  initialWorktreeDraft?: WorkspaceWorktreeDraft;
  getDefaultWorktreeBaseBranch?: () => string;
  onConfirm: WorkspaceSelectionHandler;
  /** Execution workspace changes can only target the current host. */
  allowHostChange?: boolean;
  hostLabel?: string;
  hosts?: Host[];
  reconnectHost?: {
    id: string;
    disabled: boolean;
    onClick: () => void;
    action: ReactNode;
  };
  hostActions?: ReactNode | ((selectedHostId: string | null) => ReactNode);
  /** Cloud workspaces have no filesystem until their runner is provisioned. */
  pathUnavailableReason?: string;
  workspacePath?: string;
  occupancyForPath?: (path: string) => number;
  onCancel?: () => void;
  title?: string;
  description?: string;
  busy?: boolean;
  children?: ReactNode;
  /** The owner controls dismissal when applying execution changes. */
  closeOnConfirm?: boolean;
}

/** Each opening gets an isolated draft; false/rejected confirmation retains it. */
export function WorkspaceSelectionDialog(props: WorkspaceSelectionDialogProps) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next) props.onCancel?.();
        props.onOpenChange(next);
      }}
    >
      {props.open && <WorkspaceSelectionContent {...props} />}
    </Dialog>
  );
}

function WorkspaceSelectionContent(props: WorkspaceSelectionDialogProps) {
  const { returnFocusTo } = props;
  const openingUrl = useRef(returnFocusTo?.ownerDocument.URL);
  // A host refresh must not replace the open instructions or a draft folder choice.
  const [connectOnly] = useState(props.connectOnly);
  function onCloseAutoFocus(event: Event) {
    if (!returnFocusTo) return;
    event.preventDefault();
    const doc = returnFocusTo.ownerDocument;
    if (
      doc.URL === openingUrl.current &&
      doc.activeElement === doc.body &&
      returnFocusTo.isConnected &&
      !returnFocusTo.matches(":disabled") &&
      !returnFocusTo.closest('[hidden], [inert], [aria-hidden="true"]')
    ) {
      returnFocusTo.focus({ preventScroll: true });
    }
  }
  return connectOnly ? (
    <ConnectHostDialogContent onCloseAutoFocus={onCloseAutoFocus} />
  ) : (
    <WorkspacePickerContent {...props} onCloseAutoFocus={onCloseAutoFocus} />
  );
}

function WorkspacePickerContent({
  onCloseAutoFocus,
  hostId,
  initialPath,
  initialWorktreeDraft,
  getDefaultWorktreeBaseBranch,
  onOpenChange,
  onConfirm,
  allowHostChange = true,
  hostLabel,
  hosts: suppliedHosts,
  reconnectHost,
  hostActions,
  pathUnavailableReason,
  workspacePath,
  occupancyForPath,
  onCancel,
  title = "Select workspace",
  description = "Choose a host and folder to use as the workspace.",
  busy = false,
  children,
  closeOnConfirm = true,
}: WorkspaceSelectionDialogProps & { onCloseAutoFocus: (event: Event) => void }) {
  const [connectOpen, setConnectOpen] = useState(false);
  const hostsQuery = useHosts({ refetchOnFocus: connectOpen });
  const hosts = suppliedHosts ?? hostsQuery.data ?? [];
  const [selectedHostId, setSelectedHostId] = useState(hostId);
  const [drafts, setDrafts] = useState<Record<string, string>>({
    [hostId ?? ""]: initialPath ?? "",
  });
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<WorkspacePickerHandle>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A closed or replaced opening must never dismiss a later opening.
  // The ref is cleared by the content's lifecycle, independently of the caller.
  const { addRecent } = useRecentWorkspaces(selectedHostId);
  const selectedHost = hosts.find((host) => host.host_id === selectedHostId);
  const choices = allowHostChange ? hosts : hosts.filter((host) => host.host_id === hostId);
  const missingSelected = !choices.some((host) => host.host_id === selectedHostId);
  const actions = typeof hostActions === "function" ? hostActions(selectedHostId) : hostActions;

  async function confirm(path: string, worktree?: WorkspaceWorktreeDraft) {
    if (inFlight.current || busy) return;
    inFlight.current = true;
    setConfirming(true);
    setError(null);
    try {
      const result = await onConfirm({
        hostId: selectedHostId,
        path,
        ...(worktree && { worktree }),
      });
      if (result === false || !mounted.current) return;
      addRecent(path);
      if (closeOnConfirm) onOpenChange(false);
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      inFlight.current = false;
      if (mounted.current) setConfirming(false);
    }
  }

  return (
    <DialogContent
      showCloseButton={false}
      className="flex h-[min(36rem,calc(100dvh-2rem))] max-w-[min(64rem,calc(100vw-2rem))] flex-col gap-0 overflow-hidden rounded-lg p-0 sm:max-w-[min(64rem,calc(100vw-2rem))]"
      data-testid="workspace-selection-dialog"
      onCloseAutoFocus={onCloseAutoFocus}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        const content = event.currentTarget as HTMLElement;
        requestAnimationFrame(() =>
          content
            ?.querySelector<HTMLInputElement>('[data-testid="workspace-picker-path-input"]')
            ?.focus(),
        );
      }}
    >
      <DialogHeader className="h-[var(--density-header-height)] shrink-0 flex-row items-center justify-between gap-2 bg-[var(--workspace-appbar)] pl-[calc(0.75rem+var(--list-row-padding-inline))] pr-0.5 text-left [&_[data-header-action-button]]:size-[calc(var(--density-header-height)-4px)]">
        <DialogTitle className="min-h-0 min-w-0 truncate pr-0 text-base font-semibold leading-none">
          {title}
        </DialogTitle>
        <DialogDescription className="sr-only">{description}</DialogDescription>
        <HeaderActionButton
          aria-label="Close"
          tooltip={false}
          onClick={() => {
            onCancel?.();
            onOpenChange(false);
          }}
        >
          <XIcon className="size-4" />
        </HeaderActionButton>
      </DialogHeader>
      <div
        className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden md:grid-cols-[15rem_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)]"
        data-testid="workspace-selection-sections"
      >
        <section
          aria-label="Host"
          className="min-h-0 overflow-y-auto border-b bg-[var(--workspace-chrome)] px-3 pt-2 pb-4 max-md:max-h-[min(10rem,25dvh)] md:border-r md:border-b-0"
        >
          <div className="density-list flex flex-col">
            {missingSelected && selectedHostId !== null && (
              <MenuItem
                asChild
                density="none"
                active
                className="density-row bg-[var(--workspace-selected)] text-sm hover:bg-[var(--workspace-selected)]"
              >
                <button type="button" aria-pressed="true" className="w-full text-left">
                  <MonitorIcon className="size-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{hostLabel ?? selectedHostId}</span>
                  <CheckIcon className="size-4 text-primary" aria-hidden />
                </button>
              </MenuItem>
            )}
            {choices.map((host) => {
              const reconnect =
                host.status === "offline" && reconnectHost?.id === host.host_id
                  ? reconnectHost
                  : undefined;
              return (
                <MenuItem
                  asChild
                  density="none"
                  active={host.host_id === selectedHostId}
                  key={host.host_id}
                  className={cn(
                    WORKSPACE_HOST_ROW_CLASS_NAME,
                    host.host_id === selectedHostId &&
                      "bg-[var(--workspace-selected)] hover:bg-[var(--workspace-selected)]",
                  )}
                >
                  <button
                    type="button"
                    disabled={
                      busy || confirming || (reconnect?.disabled ?? host.status !== "online")
                    }
                    aria-pressed={host.host_id === selectedHostId}
                    onClick={
                      reconnect?.onClick ??
                      (() => {
                        setSelectedHostId(host.host_id);
                        setError(null);
                      })
                    }
                    className="w-full text-left"
                    data-testid={`workspace-selection-host-${host.host_id}`}
                  >
                    <MonitorIcon className="size-4 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{host.name}</span>
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <span
                          className={cn(
                            "size-1.5 rounded-full",
                            host.status === "online" ? "bg-green-600" : "bg-muted-foreground",
                          )}
                        />
                        {host.status === "online" ? "Connected" : "Offline"}
                      </span>
                    </span>
                    {reconnect?.action ??
                      (host.host_id === selectedHostId && (
                        <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden />
                      ))}
                  </button>
                </MenuItem>
              );
            })}
            {selectedHostId === null && (hostLabel || !actions) && (
              <p className="px-2 py-2 text-sm text-muted-foreground">
                {hostLabel ?? "Choose a host"}
              </p>
            )}
            {hostsQuery.error && !suppliedHosts && (
              <p role="alert" className="px-2 text-sm text-destructive">
                {hostsQuery.error.message}
              </p>
            )}
            {actions}
          </div>
          <ConnectHostDialog open={connectOpen} onOpenChange={setConnectOpen}>
            <Button
              type="button"
              variant="ghost"
              className="density-row mt-3 h-auto w-full justify-start text-sm text-muted-foreground"
            >
              <PlusIcon className="size-4" aria-hidden />
              Add host…
            </Button>
          </ConnectHostDialog>
        </section>
        <section
          aria-label="Path"
          className="flex min-h-0 min-w-0 flex-col bg-[var(--workspace-content)] px-3 pt-2"
        >
          {pathUnavailableReason && selectedHostId === null ? (
            <p className="text-sm text-muted-foreground">{pathUnavailableReason}</p>
          ) : (
            <fieldset
              disabled={busy || confirming}
              className="flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <WorkspacePicker
                key={selectedHostId ?? "current"}
                embedded
                selectionRef={picker}
                hostId={selectedHostId}
                initialWorktreeDraft={initialWorktreeDraft}
                getDefaultWorktreeBaseBranch={getDefaultWorktreeBaseBranch}
                initialPath={
                  isNavigablePath(drafts[selectedHostId ?? ""] ?? "")
                    ? drafts[selectedHostId ?? ""]
                    : undefined
                }
                workspacePath={selectedHostId === hostId ? workspacePath : undefined}
                occupancyForPath={selectedHostId === hostId ? occupancyForPath : undefined}
                onPathChange={(path) =>
                  setDrafts((previous) =>
                    previous[selectedHostId ?? ""] === path
                      ? previous
                      : { ...previous, [selectedHostId ?? ""]: path },
                  )
                }
                onSelect={(path, worktree) => void confirm(path, worktree)}
              />
            </fieldset>
          )}
          <div className="shrink-0 pt-2 pb-4 empty:hidden">
            {children}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
        </section>
      </div>
      <div
        className="flex shrink-0 justify-end gap-2 border-t bg-[var(--workspace-content)] px-5 py-3"
        data-testid="workspace-selection-footer"
      >
        <Button
          type="button"
          variant="outline"
          className="min-h-11 md:min-h-9"
          onClick={() => {
            onCancel?.();
            onOpenChange(false);
          }}
        >
          Cancel
        </Button>
        <Button
          type="button"
          className="min-h-11 flex-1 md:min-h-9 md:flex-none"
          loading={confirming}
          disabled={
            busy || confirming || selectedHostId === null || selectedHost?.status === "offline"
          }
          onClick={() => picker.current?.confirm()}
        >
          Use workspace
        </Button>
      </div>
    </DialogContent>
  );
}
