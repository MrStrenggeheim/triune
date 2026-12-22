// Modified for Triune.
import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangleIcon } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { DisabledActionTooltip } from "@/components/DisabledActionTooltip";
import { useSessionActionRestrictions } from "@/hooks/useSessionActionRestrictions";
import { SESSION_ACTIONS_LOADING } from "@/lib/sessionCapabilities";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { parentOf, resolveWorkspacePath } from "./WorkspacePicker";
import { WorkspacePickerDialog } from "./WorkspacePickerDialog";
import { WorkspacePathField } from "./WorkspacePathField";
import { HostLabel } from "./HostLabel";
import { normalizeWorkspacePath } from "./NewChatDialog";
import { useHosts } from "@/hooks/useHosts";
import { useHostFilesystem } from "@/hooks/useHostFilesystem";
import { useRecentWorkspaces } from "@/hooks/useRecentWorkspaces";
import { useSession } from "@/hooks/useSession";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse } from "@/lib/sessionsApi";
import { setSessionHost } from "@/lib/sessionHost";
import { terminalsQueryKey, type TerminalInfo } from "@/lib/terminals";

/**
 * Move an existing session onto a different host, from the composer's
 * host badge (see ``HostBadge``).
 *
 * The server checks the source binding and prepares the destination in one request.
 * Files stay on the original machine.
 *
 * @param open - Whether the dialog is visible.
 * @param onOpenChange - Radix-controlled visibility setter.
 * @param sessionId - The session to move, e.g. ``"conv_abc"``.
 * @param currentHostId - The host it is bound to now; excluded from the
 *   picker and used for the "different machine" warning.
 */
export function SwitchHostDialog(props: Parameters<typeof SupportedSwitchHostDialog>[0]) {
  const { switchHostDisabledReason } = useSessionActionRestrictions(props.sessionId, {
    hostId: props.currentHostId,
  });
  if (switchHostDisabledReason) {
    const loading = switchHostDisabledReason === SESSION_ACTIONS_LOADING;
    return (
      <Dialog open={props.open} onOpenChange={props.onOpenChange}>
        <DialogContent data-testid="switch-host-dialog" className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Switch host</DialogTitle>
            <DialogDescription role="status">{switchHostDisabledReason}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
              Cancel
            </Button>
            {!loading && (
              <DisabledActionTooltip reason={switchHostDisabledReason} label="Switch host">
                <Button data-testid="switch-host-button" disabled>
                  Switch host
                </Button>
              </DisabledActionTooltip>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  return <SupportedSwitchHostDialog {...props} />;
}

function SupportedSwitchHostDialog({
  open,
  onOpenChange,
  sessionId,
  currentHostId,
  initialHostId,
  initialPath,
  onSwitched,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  currentHostId: string | null;
  initialHostId?: string;
  initialPath?: string;
  onSwitched?: () => void;
}) {
  const queryClient = useQueryClient();
  const { data: hosts } = useHosts({ enabled: open });

  const [selectedHostId, setSelectedHostId] = useState<string | null>(initialHostId ?? null);
  const [workspace, setWorkspace] = useState(initialPath ?? "");
  const [browsing, setBrowsing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { session } = useSession(sessionId);
  const [origin] = useState(() => ({
    expected_host_id: currentHostId,
    expected_runner_id: session?.runnerId ?? null,
    expected_workspace: session?.workspace ?? null,
  }));

  const { recent, addRecent } = useRecentWorkspaces(selectedHostId);

  const targetHosts = useMemo(
    () =>
      (hosts ?? []).filter((h) => h.status === "online" && h.host_id !== origin.expected_host_id),
    [hosts, origin],
  );

  // Land on a usable selection instead of an empty form: take the first
  // available host as soon as the list arrives.
  useEffect(() => {
    if (open && selectedHostId === null && targetHosts.length > 0) {
      setSelectedHostId(targetHosts[0].host_id);
    }
  }, [open, selectedHostId, targetHosts]);

  // Home listing for the chosen host. Shares the picker's query key, so
  // opening the browser afterwards costs no extra request.
  const { data: homeListing, isPlaceholderData } = useHostFilesystem(
    selectedHostId,
    selectedHostId === null ? null : "",
  );
  // Entries share one parent, so the home listing's first entry resolves the
  // host's absolute home directory.
  const firstHomeEntry = homeListing && !isPlaceholderData ? homeListing.entries[0] : undefined;
  const resolvedHome = firstHomeEntry ? parentOf(firstHomeEntry.path) : null;

  // A path is meaningless on a machine it didn't come from, so clear the
  // field whenever the target changes and let the default below refill it.
  const prevHostId = useRef<string | null>(initialHostId ?? null);
  const userEditedRef = useRef(false);
  useEffect(() => {
    if (prevHostId.current === selectedHostId) return;
    prevHostId.current = selectedHostId;
    setWorkspace("");
    userEditedRef.current = false;
  }, [selectedHostId]);

  // Default the directory for the chosen host: the last workspace used
  // there, else its home. Never overwrites typed text — a late-arriving
  // home listing must not clobber what the user is entering.
  useEffect(() => {
    if (!open || selectedHostId === null || workspace !== "" || userEditedRef.current) return;
    const preferred = recent[0] ?? resolvedHome;
    if (preferred) setWorkspace(preferred);
  }, [open, selectedHostId, workspace, recent, resolvedHome]);

  function handleWorkspaceChange(next: string): void {
    userEditedRef.current = true;
    setWorkspace(next);
  }

  function handleOpenChange(next: boolean): void {
    if (!next) {
      setSelectedHostId(null);
      setWorkspace("");
      setBrowsing(false);
      setError(null);
      setSubmitting(false);
      prevHostId.current = null;
      userEditedRef.current = false;
    }
    onOpenChange(next);
  }

  // Resolve a typed "~/…" path to its absolute form against the host's home
  // (resolvedHome, above), so it's directly submittable without opening the
  // tree browser (the server never expands ~). Already-absolute values pass
  // through; a tilde path stays unresolved until the home listing arrives.
  const resolvedWorkspace = resolveWorkspacePath(workspace, resolvedHome);
  const workspaceTrimmed = resolvedWorkspace ?? normalizeWorkspacePath(workspace) ?? "";
  const workspaceValid = resolvedWorkspace !== null;

  function commitWorkspacePath(path: string): void {
    handleWorkspaceChange(path);
    setBrowsing(true);
  }

  async function handleSwitch(): Promise<void> {
    if (!selectedHostId || !workspaceValid) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await authenticatedFetch(
        `/v1/hosts/${encodeURIComponent(selectedHostId)}/switch`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session_id: sessionId, workspace: workspaceTrimmed, ...origin }),
        },
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
      setSessionHost(sessionId, selectedHostId);
      addRecent(workspaceTrimmed);
      // Close before refreshing. The session refetch reports the new host,
      // and keeping the dialog on screen for two round trips leaves it
      // sitting in "Switching…" long after the move has landed.
      handleOpenChange(false);
      onSwitched?.();
      void queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
      void queryClient.invalidateQueries({ queryKey: ["session-agent", sessionId] });
      void queryClient.invalidateQueries({ queryKey: ["session-workspace", sessionId] });
      void queryClient.invalidateQueries({ queryKey: ["chat-workbench-workspace"] });
      void queryClient.invalidateQueries({ queryKey: ["conversations"] });
      // The old host's shells don't follow the session, but the terminals
      // cache is SSE-primary with union-on-fetch semantics and never goes
      // stale (staleTime: Infinity in useTerminals) — left alone, the strip
      // keeps rendering the previous host's terminals. Clear, then refetch
      // from the new runner; an entry racing the fetch survives via the
      // queryFn union.
      queryClient.setQueryData<TerminalInfo[]>(terminalsQueryKey(sessionId), []);
      void queryClient.invalidateQueries({ queryKey: terminalsQueryKey(sessionId) });
    } catch (e) {
      void queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
      setError(
        e instanceof Error ? e.message : "Couldn't confirm the switch. Check the current host.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const noTargets = hosts !== undefined && targetHosts.length === 0;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent data-testid="switch-host-dialog" className="flex flex-col gap-4 sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Switch host</DialogTitle>
          <DialogDescription>Move this session to another connected machine.</DialogDescription>
        </DialogHeader>

        {noTargets ? (
          <p className="text-xs text-muted-foreground" data-testid="switch-host-no-targets">
            No other hosts are online. Connect one with <code>triune host</code> and try again.
          </p>
        ) : (
          <>
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">Host</span>
              <Select
                value={selectedHostId ?? ""}
                onValueChange={(v) => setSelectedHostId(v)}
                componentId="switch_host.host"
              >
                <SelectTrigger className="w-full text-xs" data-testid="switch-host-select">
                  <SelectValue placeholder="Select a host" />
                </SelectTrigger>
                <SelectContent>
                  {targetHosts.map((host) => (
                    <SelectItem
                      key={host.host_id}
                      value={host.host_id}
                      data-testid={`switch-host-option-${host.host_id}`}
                    >
                      <HostLabel host={host} />
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">Working directory</span>
              {selectedHostId ? (
                <>
                  <WorkspacePathField
                    hostId={selectedHostId}
                    value={workspace}
                    onChange={handleWorkspaceChange}
                    onBrowse={() => setBrowsing((v) => !v)}
                    onCommit={commitWorkspacePath}
                    recent={recent}
                    dropdownDisabled={browsing}
                  />
                  <WorkspacePickerDialog
                    open={browsing}
                    onOpenChange={setBrowsing}
                    hostId={selectedHostId}
                    initialPath={workspaceTrimmed}
                    onConfirm={handleWorkspaceChange}
                  />
                  <p
                    className="flex items-start gap-1.5 text-xs text-warning"
                    data-testid="switch-host-warning"
                  >
                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                    <span>
                      Files don't move across hosts. Anything uncommitted stays on the old machine,
                      and the agent picks up in this directory instead.
                    </span>
                  </p>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Select a host to choose a directory.
                </p>
              )}
            </div>

            {error !== null && (
              <div
                role="alert"
                className="text-xs text-destructive"
                data-testid="switch-host-error"
              >
                {error}
              </div>
            )}

            <DialogFooter>
              {/* `loading` overlays a centered spinner and disables the
                  button while holding its width — the shared affordance every
                  other submit button here uses. */}
              <Button
                data-testid="switch-host-button"
                disabled={
                  !targetHosts.some((host) => host.host_id === selectedHostId) || !workspaceValid
                }
                loading={submitting}
                onClick={handleSwitch}
              >
                Switch host
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
