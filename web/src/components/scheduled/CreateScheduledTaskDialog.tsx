// Modified for Triune.
// Dialog for creating or editing a scheduled task. Reuses the existing agent,
// host, and workspace pickers where the backend can persist those fields.

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FolderOpenIcon, TriangleAlertIcon } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Label } from "@/components/scheduled/Label";
import { McpRegistryPicker } from "@/components/McpRegistry";
import { useMcpRegistryCatalog } from "@/hooks/useMcpRegistry";
import { ScheduleFields } from "@/components/scheduled/ScheduleFields";
import { ExecutionDefaultsFields } from "@/components/ExecutionDefaultsFields";
import { ExecutionPermissionDialog } from "@/components/ExecutionPermissionDialog";
import {
  isPermissionConfirmationRequired,
  PERMISSION_CONFIRMATION_REQUIRED,
  useExecutionDefaults,
  type ExecutionPreferences,
} from "@/hooks/useExecutionDefaults";
import { WorkspacePickerDialog } from "@/shell/WorkspacePickerDialog";
import { useAvailableAgents } from "@/hooks/useAvailableAgents";
import { useHosts } from "@/hooks/useHosts";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled, sandboxOptionLabel } from "@/lib/capabilities";
import { readDefaultAgentId } from "@/lib/defaultAgentPreferences";
import { readLastAgentId } from "@/lib/agentPreferences";
import { listProjects, type Project } from "@/lib/projectsApi";
import {
  useCreateScheduledTask,
  useScheduledTaskRuns,
  useUpdateScheduledTask,
} from "@/hooks/useScheduledTasks";
import { selectableSessionAgents } from "@/lib/agentGrouping";
import {
  isBackdropOverlay,
  isInsidePopper,
  shouldGuardDialogDismiss,
} from "@/lib/dialogDismissGuard";
import {
  buildRRule,
  DEFAULT_SCHEDULE_MODEL,
  parseRRuleToScheduleModel,
  validateSchedule,
  type ScheduleModel,
} from "@/lib/scheduleBuilder";
import {
  ScheduledTaskApiError,
  type ScheduledTask,
  type ScheduledTaskExecutionTarget,
  type TaskPermissionReview,
} from "@/lib/scheduledTasksApi";
import { localTimezone } from "@/lib/timezones";

function savedOverrides(task: ScheduledTask | null): ExecutionPreferences {
  if (!task) return {};
  if (task.executionOverrides) return task.executionOverrides;
  // Older tasks only stored explicit, non-null choices in these three columns.
  return {
    ...(task.modelOverride != null ? { model: task.modelOverride } : {}),
    ...(task.reasoningEffort != null ? { effort: task.reasoningEffort } : {}),
    ...(task.permissionMode != null ? { approval: task.permissionMode } : {}),
  };
}

function AutomationProject({
  value,
  onChange,
  onOpenChange,
}: {
  value: string | null;
  onChange: (project: Project | null) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const {
    data: projects = [],
    isError,
    isLoading,
  } = useQuery({
    queryKey: ["projects", "automation"],
    queryFn: () => listProjects(),
  });
  if (!value && !projects.length && !isError) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="task-project">Project (optional)</Label>
      <Select
        value={value ?? "none"}
        onOpenChange={onOpenChange}
        onValueChange={(id) => onChange(projects.find((project) => project.id === id) ?? null)}
      >
        <SelectTrigger id="task-project" className="w-full">
          <SelectValue placeholder={isLoading ? "Loading projects…" : "Unavailable project"} />
        </SelectTrigger>
        <SelectContent position="popper" align="start">
          <SelectItem value="none">No project</SelectItem>
          {projects.map((project) => (
            <SelectItem key={project.id} value={project.id}>
              {project.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {isError && (
        <p role="alert" className="text-sm text-destructive">
          Couldn’t load projects.
        </p>
      )}
    </div>
  );
}

const missedRunChoices = new Map([
  [0, "Skip missed runs"],
  [3600, "Run once if less than an hour late"],
  [86400, "Run once if less than a day late"],
]);

export function CreateScheduledTaskDialog({
  open,
  onOpenChange,
  initialName,
  initialPrompt,
  editingTask = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Seed values applied to Name/Prompt when the dialog opens (e.g. from a
   *  "Suggestions" suggestion chip). Omitted → the fields start empty. */
  initialName?: string;
  initialPrompt?: string;
  editingTask?: ScheduledTask | null;
}) {
  const { data: agents } = useAvailableAgents({ enabled: open });
  const { data: hosts } = useHosts({ enabled: open });
  const info = useServerInfo();
  const persistent = isFeatureEnabled(info, "automations_v2");
  const [projectId, setProjectId] = useState<string | null>(null);
  const [projectAgent, setProjectAgent] = useState<string | null>(null);
  const [catchUpSeconds, setCatchUpSeconds] = useState<number | null>(null);
  const [accounts, setAccounts] = useState<Record<string, string>>({});
  const registryEnabled = info !== "loading" && !!info.enabled_connections?.includes("mcp");
  const catalog = useMcpRegistryCatalog(open && registryEnabled);
  const [defaultAgent, setDefaultAgent] = useState<string | null>(null);
  // Gates the "new sandbox each run" option: only servers that can actually
  // serve a managed launch advertise it (same flag New Chat's sandbox option
  // gates on). "loading" → treat as disabled until /v1/info resolves.
  const managedSandboxesEnabled = info !== "loading" && info.managed_sandboxes_enabled;
  // Provider-named label for the sandbox host option (e.g. "Modal Sandbox"),
  // falling back to the generic "New Sandbox" — same helper the New Chat picker uses.
  const sandboxLabel = sandboxOptionLabel(info !== "loading" ? info.sandbox_provider : null);
  const createMutation = useCreateScheduledTask();
  const updateMutation = useUpdateScheduledTask();
  const isEdit = editingTask !== null;
  const runHistory = useScheduledTaskRuns(
    editingTask?.id ?? "",
    open && editingTask?.lastRunStatus === "failed",
  );
  // The agent's defaults can widen after this automation was saved. Its runs then wait for consent.
  const awaitsConsent =
    isEdit && runHistory.data?.[0]?.errorCode === PERMISSION_CONFIRMATION_REQUIRED;

  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [schedule, setSchedule] = useState<ScheduleModel>(DEFAULT_SCHEDULE_MODEL);

  // A bare harness pick uses the id of its built-in agent, as the new-chat composer does.
  const [pickedAgentId, setPickedAgentId] = useState<string | null>(null);
  const defaults = useExecutionDefaults(open);
  const [overrides, setOverrides] = useState<ExecutionPreferences | null>(null);
  const [review, setReview] = useState<{ scope: TaskPermissionReview; changed: boolean } | null>(
    null,
  );
  const submission = useRef(0);
  // When on, each fire runs in a FRESH managed sandbox (execution_target =
  // "managed_sandbox") instead of a connected host; hides the host/workspace
  // pickers. Only offered when the server advertises managed sandboxes.
  const [sandboxMode, setSandboxMode] = useState(false);

  const agentList = useMemo(() => selectableSessionAgents(agents ?? []), [agents]);
  const preferred = pickedAgentId ?? editingTask?.agentId ?? projectAgent ?? defaultAgent;
  const effectiveAgentId = preferred ?? agentList[0]?.id ?? null;
  const selectedAgent = agentList.find((a) => a.id === effectiveAgentId);
  const agentLabel = selectedAgent
    ? selectedAgent.display_name
    : isEdit && editingTask
      ? editingTask.agentId
      : "Select agent";
  // Editing a task only rebinds the agent when the user actually picks a
  // different one — the prefill starts equal to the task's own agent.
  const agentChanged =
    isEdit && effectiveAgentId !== null && effectiveAgentId !== editingTask?.agentId;

  const sourceId =
    !agentChanged && editingTask?.sourceAgentId ? editingTask.sourceAgentId : effectiveAgentId;
  const source = agents?.find((agent) => agent.id === sourceId);
  const inherited = {
    harness: source?.harness ?? null,
    ...(sourceId ? defaults.data?.agents[sourceId] : {}),
  };
  const original = agentChanged ? {} : savedOverrides(editingTask);
  const picked = overrides ?? original;
  // A fresh sandbox has no personal account or speed setting, so the server rejects them.
  const cleared: ExecutionPreferences = {};
  if (sandboxMode) {
    const wanted: ExecutionPreferences = { ...inherited, ...picked };
    if (wanted.account) cleared.account = null;
    if (wanted.speed) cleared.speed = null;
  }
  const choices = { ...picked, ...cleared };

  function handleAgentChange(agentId: string, next: ExecutionPreferences) {
    const chosen = Object.keys(next).length > 0;
    // Picking the current agent again keeps this automation's own choices.
    if (chosen || agentId !== effectiveAgentId) setOverrides(chosen ? next : null);
    setPickedAgentId(agentId);
  }

  // ── Nested dropdown dismiss guard ─────────────────────────────────────────
  // The agent picker and host/schedule Selects portal dropdowns OUTSIDE DialogContent.
  // Two dismiss paths leak through to the Dialog and close the whole modal:
  //   (a) picking an option — the closing pointerdown lands in the popper;
  //   (b) clicking empty modal body (or the trigger) while a dropdown is open —
  //       the target is the dialog body, and the portal ALSO emits a
  //       focus-outside as it unmounts.
  // Target-sniffing (isInsidePopper) only covers (a). To cover (b) too, track
  // whether ANY dropdown is open, and keep the guard armed for a short grace
  // window after it closes so the trailing pointerup/focus transition that
  // Radix reports as "interact outside" is absorbed. See `guardDialogDismiss`.
  const selectOpenCountRef = useRef(0);
  const selectClosedAtRef = useRef(0);
  const [workspaceBrowserOpen, setWorkspaceBrowserOpen] = useState(false);
  function handleSelectOpenChange(isOpen: boolean) {
    if (isOpen) {
      selectOpenCountRef.current += 1;
    } else {
      selectOpenCountRef.current = Math.max(0, selectOpenCountRef.current - 1);
      selectClosedAtRef.current = Date.now();
    }
  }
  /** preventDefault the Dialog's outside-dismiss ONLY for the narrow nested-Select
   * cases — a click inside portalled dropdown content (path a) or while a dropdown
   * is open (path b),
   * plus a short grace window for the trailing focus-outside a dropdown emits as
   * it unmounts. A genuine click on the backdrop OVERLAY always dismisses: its target
   * is the overlay itself (never a popper), so we let it through even inside the
   * grace window — this is the fix for backdrop-click-to-close being swallowed.
   * Escape + Cancel are unaffected (they don't route through this guard). */
  function guardDialogDismiss(event: { target: EventTarget | null; preventDefault: () => void }) {
    if (workspaceBrowserOpen) {
      event.preventDefault();
      return;
    }
    if (
      shouldGuardDialogDismiss(event.target, {
        selectOpen: selectOpenCountRef.current > 0,
        msSinceSelectClose: Date.now() - selectClosedAtRef.current,
      })
    ) {
      event.preventDefault();
    }
  }
  // Optional pinned host/workspace. "" = unset (server resolves at fire time).
  const [hostId, setHostId] = useState<string>("");
  const [workspacePicked, setWorkspacePicked] = useState(false);
  const [workspace, setWorkspace] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [scheduleUnsupported, setScheduleUnsupported] = useState(false);

  // Seed Name/Prompt on the closed→open transition ONLY. Keying off the
  // transition (not `open` being true) means we never clobber the user's edits
  // while the dialog stays open. Each fresh open is AUTHORITATIVE — the fields
  // are set to the initial values, or cleared to "" when none are supplied — so
  // a stale prefill can never leak into a subsequent manual open regardless of
  // how the prior instance was closed, and switching chips reseeds.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {
      setProjectId(editingTask?.projectId ?? null);
      setWorkspacePicked(false);
      setProjectAgent(null);
      setDefaultAgent(readDefaultAgentId() ?? readLastAgentId());
      setCatchUpSeconds(editingTask?.catchUpSeconds ?? null);
      setAccounts(editingTask?.mcpAccounts ?? {});
      setOverrides(null);
      submission.current++;
      setReview(null);
      if (editingTask) {
        const parsedSchedule = parseRRuleToScheduleModel(editingTask.rrule);
        setName(editingTask.name);
        setPrompt(editingTask.prompt);
        setPickedAgentId(editingTask.agentId);
        setSchedule(parsedSchedule ?? DEFAULT_SCHEDULE_MODEL);
        setScheduleUnsupported(parsedSchedule === null);
        setHostId(editingTask.hostId ?? "");
        setWorkspace(editingTask.workspace ?? "");
        setSandboxMode(editingTask.executionTarget === "managed_sandbox");
      } else {
        setName(initialName ?? "");
        setPrompt(initialPrompt ?? "");
        setPickedAgentId(null);
        setSchedule(DEFAULT_SCHEDULE_MODEL);
        setScheduleUnsupported(false);
        setHostId("");
        setWorkspace("");
        setSandboxMode(false);
      }
      setError(null);
    }
    wasOpen.current = open;
  }, [open, initialName, initialPrompt, editingTask]);

  const hostOptions = hosts ?? [];
  const preservePinnedHost = isEdit && editingTask?.hostId != null;
  // The resolved Host for the pinned id, or undefined when none is pinned.
  const selectedHost = hostId === "" ? undefined : hostOptions.find((h) => h.host_id === hostId);
  // Host whose `configured_harnesses` drives the picker's "needs setup" badges.
  // Host is optional on scheduled tasks; unset means resolve the connected host
  // at fire time, so we must not require the user to pin one before the
  // readiness affordance appears. Fall back to the first ONLINE host for badge
  // computation only — this does NOT change the form's `hostId` value (which
  // stays "" = resolve-at-fire); it just gives the picker a readiness map so
  // unconfigured agents show "needs setup" immediately, matching how the
  // interactive New Chat dialog auto-selects the first online host on mount.
  const badgeHost =
    selectedHost ?? hostOptions.find((h) => h.status === "online") ?? hostOptions[0];

  // A workspace is only valid with a host — mirror the server's pairing rule so
  // the user gets inline feedback instead of a 400. In sandbox mode there is no
  // host/workspace pairing at all, so the rule doesn't apply.
  const workspaceWithoutHost = !sandboxMode && workspace.trim() !== "" && hostId === "";
  // Block submit on an invalid schedule (bad interval, empty multi-select) so
  // the form never posts an RRULE the server's validate_rrule would 400.
  const scheduleInvalid = scheduleUnsupported || validateSchedule(schedule) !== null;
  const mutationPending = createMutation.isPending || updateMutation.isPending;
  const attached = Object.keys(accounts);
  const managed = registryEnabled
    ? catalog.services.filter((service) => {
        const access = service.access;
        return (
          service.connected &&
          service.automation_grant &&
          access?.tools.length &&
          (service.auth === "bearer" || service.auth === "oauth") &&
          !access.session_id &&
          (!access.agent_id || access.agent_id === effectiveAgentId) &&
          (!access.host_id || access.host_id === hostId) &&
          (!service.expires_at || service.renewable || service.expires_at * 1000 > Date.now()) &&
          (!Object.hasOwn(accounts, service.id) ||
            accounts[service.id] === service.automation_grant)
        );
      })
    : [];
  const invalidAccounts =
    attached.length > 0 &&
    (catalog.loading ||
      catalog.error ||
      attached.some((id) => !managed.some((service) => service.id === id)));
  const canSubmit =
    name.trim() !== "" &&
    prompt.trim() !== "" &&
    (selectedAgent !== undefined || (isEdit && !agentChanged)) &&
    !workspaceWithoutHost &&
    !scheduleInvalid &&
    !invalidAccounts &&
    !defaults.isPending &&
    !defaults.isError &&
    !defaults.isFetching &&
    !(editingTask?.lastRunStatus === "failed" && runHistory.isFetching) &&
    !mutationPending;

  function resetForm() {
    setName("");
    setPrompt("");
    setPickedAgentId(null);
    setOverrides(null);
    submission.current++;
    setReview(null);
    setSchedule(DEFAULT_SCHEDULE_MODEL);
    setHostId("");
    setWorkspace("");
    setWorkspaceBrowserOpen(false);
    setSandboxMode(false);
    setError(null);
    setScheduleUnsupported(false);
  }

  function handleOpenChange(next: boolean) {
    if (!next) resetForm();
    onOpenChange(next);
  }

  const hostChanged = !sandboxMode && hostId !== "" && hostId !== editingTask?.hostId;
  const workspaceChanged =
    !sandboxMode &&
    hostId !== "" &&
    workspace.trim() !== "" &&
    workspace.trim() !== editingTask?.workspace;
  const scope = review?.scope;
  const machine = scope?.host_id
    ? (hostOptions.find((host) => host.host_id === scope.host_id)?.name ?? scope.host_id)
    : "Most recently active connected machine";

  async function handleSubmit(permissionRevision?: string) {
    if (!canSubmit) return;
    const attempt = ++submission.current;
    setReview(null);
    setError(null);
    try {
      // A sandbox task runs hostless (fresh sandbox per fire), so host/workspace
      // are omitted. Only send executionTarget when it's meaningful: on create
      // when sandbox is chosen (connected_host is the server default), and on
      // edit only when it actually changed — mirroring how agentId is threaded.
      const executionTarget: ScheduledTaskExecutionTarget = sandboxMode
        ? "managed_sandbox"
        : "connected_host";
      const executionTargetChanged = editingTask
        ? editingTask.executionTarget !== executionTarget
        : sandboxMode;
      const input = {
        name: name.trim(),
        ...(attached.length || Object.keys(editingTask?.mcpAccounts ?? {}).length
          ? { mcpAccounts: accounts }
          : {}),
        ...(persistent && projectId !== (editingTask?.projectId ?? null) ? { projectId } : {}),
        ...(persistent && catchUpSeconds !== (editingTask?.catchUpSeconds ?? null)
          ? { catchUpSeconds }
          : {}),
        prompt: prompt.trim(),
        rrule: buildRRule(schedule),
        timezone: editingTask?.timezone ?? localTimezone(),
        ...(executionTargetChanged ? { executionTarget } : {}),
        ...(hostChanged ? { hostId } : {}),
        ...(workspaceChanged || (hostChanged && workspace.trim())
          ? { workspace: workspace.trim() }
          : {}),
        // Resending unchanged choices makes the server check consent again.
        ...(overrides !== null || agentChanged || Object.keys(cleared).length > 0 || awaitsConsent
          ? { executionOverrides: choices }
          : {}),
        ...(permissionRevision ? { confirmBroaderPermissions: true, permissionRevision } : {}),
      };
      if (editingTask) {
        await updateMutation.mutateAsync({
          id: editingTask.id,
          input: {
            ...input,
            // Only on a real switch: sending the unchanged agent is a server-side
            // no-op, but omitting it keeps the PATCH honest about what changed.
            ...(agentChanged && effectiveAgentId !== null ? { agentId: effectiveAgentId } : {}),
          },
        });
      } else {
        if (effectiveAgentId === null) return;
        await createMutation.mutateAsync({
          ...input,
          agentId: effectiveAgentId,
        });
      }
      if (submission.current === attempt) handleOpenChange(false);
    } catch (err) {
      if (submission.current !== attempt) return;
      if (err instanceof ScheduledTaskApiError && isPermissionConfirmationRequired(err)) {
        // The server resolves the complete scope, including changes in another tab.
        // Every conflict requires a new decision, even if the mode looks unchanged.
        if (err.review) setReview({ scope: err.review, changed: !!permissionRevision });
        else setError("Couldn’t verify unattended access. Refresh before trying again.");
        return;
      }
      setError(
        err instanceof ScheduledTaskApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : isEdit
              ? "Couldn't update the automation."
              : "Couldn't create the automation.",
      );
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="flex max-h-[90vh] flex-col overflow-hidden p-0 sm:max-w-[560px]"
        data-testid="create-scheduled-task-dialog"
        // Keep a nested Select's dismiss (pick an option, OR click empty modal
        // body / trigger while it's open) from closing the whole Dialog. See
        // `guardDialogDismiss` — it covers both the popper-target path and the
        // Select-open + focus-outside path, while leaving real backdrop clicks
        // and Escape to close as normal.
        onPointerDownOutside={guardDialogDismiss}
        onInteractOutside={guardDialogDismiss}
      >
        <DialogHeader className="shrink-0 px-6 pt-6 pb-0">
          <DialogTitle>{isEdit ? "Edit automation" : "New automation"}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? "Update this recurring agent session."
              : "Runs an agent session on a recurring schedule."}
          </DialogDescription>
        </DialogHeader>

        <div
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-4"
          data-testid="scheduled-task-dialog-body"
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="task-name">Name</Label>
            <Input
              id="task-name"
              value={name}
              placeholder="daily-brief"
              data-testid="task-name-input"
              className="text-ui"
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="task-prompt">Prompt</Label>
            <Textarea
              id="task-prompt"
              value={prompt}
              rows={3}
              placeholder="What should the agent do each run?"
              data-testid="task-prompt-input"
              componentId="tasks.scheduled.prompt"
              // No native resize grip — match the clean styling of the other fields.
              className="resize-none text-ui"
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>

          {persistent && open && (
            <AutomationProject
              value={projectId}
              onOpenChange={handleSelectOpenChange}
              onChange={(project) => {
                setProjectId(project?.id ?? null);
                if (isEdit) return;
                const config = project?.config;
                if (pickedAgentId === null) {
                  setProjectAgent(config?.agent_id || null);
                  setOverrides(null);
                }
                if (!workspacePicked) {
                  const pin =
                    config?.host_id && hostOptions.some((h) => h.host_id === config.host_id);
                  setHostId(pin ? config.host_id! : "");
                  setWorkspace(pin ? (config.workspace ?? "") : "");
                }
              }}
            />
          )}
          <div className="flex flex-col gap-1.5">
            <Label>Runs with</Label>
            {defaults.isError ? (
              <p role="alert" className="text-sm text-destructive">
                Couldn’t load agent defaults.{" "}
                <Button type="button" variant="link" onClick={() => void defaults.refetch()}>
                  Retry
                </Button>
              </p>
            ) : (
              <div data-testid="task-agent-picker">
                <ExecutionDefaultsFields
                  value={choices}
                  inherited={inherited}
                  agents={agentList}
                  agentId={effectiveAgentId}
                  agentDefaults={defaults.data?.agents}
                  onAgentChange={handleAgentChange}
                  placeholder={agentLabel}
                  managed={sandboxMode}
                  // The host is optional, so list the choices of the machine likely to run this.
                  host={sandboxMode ? undefined : badgeHost}
                  disabled={mutationPending || defaults.isPending}
                  onChange={setOverrides}
                  onOpenChange={handleSelectOpenChange}
                />
              </div>
            )}
            {awaitsConsent && (
              <p role="alert" className="text-sm text-destructive">
                The last run didn’t start because its permissions need review. Check the agent’s
                current files and settings, then save to review permissions.
              </p>
            )}
            {agentChanged && (
              <p className="text-sm text-muted-foreground">
                Future runs use {agentLabel}; past runs keep the agent they ran with
              </p>
            )}
            {!selectedAgent && preferred && (!isEdit || agentChanged) && (
              <p role="alert" className="text-sm text-destructive">
                This agent is unavailable. Choose another agent.
              </p>
            )}
          </div>

          <ScheduleFields
            model={schedule}
            onChange={(next) => {
              setScheduleUnsupported(false);
              setSchedule(next);
            }}
            onSelectOpenChange={handleSelectOpenChange}
          />
          {scheduleUnsupported && (
            <p className="text-sm text-destructive" role="alert">
              This schedule can&apos;t be edited in this form yet.
            </p>
          )}
          {persistent && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="task-missed">After downtime</Label>
              <Select
                value={String(catchUpSeconds ?? 0)}
                onValueChange={(v) => setCatchUpSeconds(Number(v) || null)}
                onOpenChange={handleSelectOpenChange}
              >
                <SelectTrigger id="task-missed" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper" align="start">
                  {[...missedRunChoices].map(([seconds, label]) => (
                    <SelectItem value={String(seconds)} key={seconds}>
                      {label}
                    </SelectItem>
                  ))}
                  {catchUpSeconds && !missedRunChoices.has(catchUpSeconds) && (
                    <SelectItem value={String(catchUpSeconds)}>
                      Run once within {catchUpSeconds} seconds
                    </SelectItem>
                  )}
                </SelectContent>
              </Select>
              <p className="text-sm text-muted-foreground">
                If a previous run is still active, the next run is skipped.
              </p>
            </div>
          )}

          {/* Timezone is inferred from the browser (localTimezone via Intl) and
              intentionally has no visible control. It is still sent in the create
              payload so the schedule evaluates in the user's local zone. */}

          {/* Host / execution target. When the server offers managed sandboxes,
              a "New Sandbox" entry sits in the same picker (mirroring the New Chat
              composer): choosing it provisions a FRESH sandbox per fire
              (execution_target=managed_sandbox, hostless) instead of a connected
              host. Otherwise the picker is the optional connected-host pin. */}
          <div className="flex flex-col gap-1.5" data-testid="task-host-field">
            <Label htmlFor="task-host">Host (optional)</Label>
            <Select
              value={sandboxMode ? SANDBOX_HOST : hostId === "" ? UNSET_HOST : hostId}
              componentId="tasks.scheduled.host"
              onValueChange={(v) => {
                setWorkspacePicked(true);
                if (v === SANDBOX_HOST) {
                  // A sandbox run is hostless; drop any pinned host/workspace.
                  setSandboxMode(true);
                  setHostId("");
                  setWorkspace("");
                  setWorkspaceBrowserOpen(false);
                  return;
                }
                if (preservePinnedHost && v === UNSET_HOST) return;
                setSandboxMode(false);
                const next = v === UNSET_HOST ? "" : v;
                setHostId(next);
                // Clearing the host invalidates any pinned workspace.
                if (next !== hostId) setWorkspace("");
                setWorkspaceBrowserOpen(false);
              }}
              onOpenChange={handleSelectOpenChange}
            >
              <SelectTrigger id="task-host" data-testid="task-host-trigger" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectItem value={UNSET_HOST} disabled={preservePinnedHost}>
                  Resolve at fire time
                </SelectItem>
                {(managedSandboxesEnabled || sandboxMode) && (
                  <SelectItem value={SANDBOX_HOST} data-testid="task-host-sandbox-option">
                    {sandboxLabel}
                  </SelectItem>
                )}
                {hostOptions.map((host) => (
                  <SelectItem key={host.host_id} value={host.host_id}>
                    {host.name} {host.status === "offline" ? "(offline)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-sm text-muted-foreground">
              {sandboxMode
                ? "Provisions a fresh sandbox for each run. Shutdown follows the server’s sandbox configuration."
                : "Leave unset to run on your connected host when the automation fires."}
            </p>
          </div>

          {!sandboxMode && hostId !== "" && (
            <div className="flex flex-col gap-1.5">
              <Label>Workspace (optional)</Label>
              <p className="text-sm text-muted-foreground">
                Defaults to the host&apos;s home directory. Pick a directory to pin it.
              </p>
              <Button
                type="button"
                variant="outline"
                className="w-full justify-start gap-2"
                onClick={() => setWorkspaceBrowserOpen(true)}
                data-testid="task-workspace-browse"
              >
                <FolderOpenIcon className="size-4 text-muted-foreground" />
                <span className="truncate">{workspace || "Browse folders…"}</span>
              </Button>
              <WorkspacePickerDialog
                open={workspaceBrowserOpen}
                onOpenChange={setWorkspaceBrowserOpen}
                hostId={hostId}
                initialPath={workspace}
                onConfirm={(path) => {
                  setWorkspacePicked(true);
                  setWorkspace(path);
                }}
              />
              {workspace && (
                <p className="truncate font-mono text-sm text-muted-foreground">{workspace}</p>
              )}
            </div>
          )}

          {(registryEnabled || attached.length > 0) && (
            <section aria-label="Connector accounts" className="flex flex-col gap-1.5">
              <h3 className="text-ui font-medium">Connector accounts</h3>
              <p className="text-sm text-muted-foreground">
                Selected accounts can use their approved tools while your browser is closed. Review
                access in Vault before scheduling.
              </p>
              {(managed.length > 0 || attached.length > 0 || catalog.error || catalog.loading) &&
              registryEnabled ? (
                <McpRegistryPicker
                  attached={attached}
                  busy={mutationPending}
                  catalog={{ ...catalog, services: managed }}
                  onToggle={(id, enabled) => {
                    const grant = managed.find((service) => service.id === id)?.automation_grant;
                    if (enabled && grant && attached.length >= 8) {
                      setError("Choose up to eight connector accounts.");
                      return;
                    }
                    setAccounts((current) => {
                      if (enabled && grant) return { ...current, [id]: grant };
                      return Object.fromEntries(
                        Object.entries(current).filter(([key]) => key !== id),
                      );
                    });
                    setError(null);
                  }}
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  No eligible accounts for this agent and host.
                </p>
              )}
              {invalidAccounts && !catalog.loading && (
                <p role="alert" className="text-sm text-destructive">
                  An account changed or became unavailable. Remove it and review access before
                  saving.
                </p>
              )}
              {!registryEnabled && attached.length > 0 && (
                <Button type="button" variant="outline" onClick={() => setAccounts({})}>
                  Remove unavailable accounts
                </Button>
              )}
            </section>
          )}
          {workspaceWithoutHost && (
            <p
              className="flex items-center gap-1.5 text-sm text-destructive"
              data-testid="workspace-without-host-error"
            >
              <TriangleAlertIcon className="size-3.5 shrink-0" />
              Pick a host before pinning a workspace.
            </p>
          )}

          {error && (
            <div
              role="alert"
              data-testid="create-error"
              className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
            >
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <DialogFooter className="mx-0 mb-0 shrink-0 rounded-none border-t-0 bg-transparent px-6 py-4 sm:justify-end">
          <Button
            variant="outline"
            onClick={() => handleOpenChange(false)}
            componentId="tasks.scheduled.cancel"
          >
            Cancel
          </Button>
          <Button
            onClick={() => void handleSubmit()}
            loading={mutationPending}
            disabled={!canSubmit}
            data-testid="create-scheduled-task-submit"
            componentId="tasks.scheduled.save"
          >
            {isEdit ? "Save changes" : "Create automation"}
          </Button>
        </DialogFooter>
        {scope && canSubmit && (
          <ExecutionPermissionDialog
            target={`Future unattended runs of ${name.trim()}`}
            settings={scope}
            onCancel={() => setReview(null)}
            onConfirm={() => void handleSubmit(scope.revision)}
          >
            {review?.changed && (
              <p role="alert" className="text-sm text-destructive">
                Access changed during review. Nothing was saved. Check the updated details.
              </p>
            )}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-ui [&>dt]:text-muted-foreground">
              <dt>Agent</dt>
              <dd>
                <bdi>{scope.agent}</bdi>
                {scope.agent_version !== null && ` · version ${scope.agent_version}`}
              </dd>
              <dt>Account</dt>
              <dd>{scope.account ?? "Harness default"}</dd>
              <dt>Machine</dt>
              <dd>
                {scope.execution_target === "managed_sandbox" ? "New sandbox each run" : machine}
              </dd>
              <dt>Workspace</dt>
              <dd className="whitespace-pre-wrap">
                {scope.workspace ??
                  (scope.execution_target === "managed_sandbox"
                    ? "Sandbox default"
                    : "Home directory")}
              </dd>
              {scope.additional_workspace_roots.length > 0 && (
                <>
                  <dt>Also allowed</dt>
                  <dd>
                    <ul className="whitespace-pre-wrap">
                      {scope.additional_workspace_roots.map((root) => (
                        <li key={root}>
                          <bdi>{root}</bdi>
                        </li>
                      ))}
                    </ul>
                  </dd>
                </>
              )}
            </dl>
          </ExecutionPermissionDialog>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Sentinel Select value for "no pinned host" — Radix Select disallows "". */
const UNSET_HOST = "__unset_host__";

/** Sentinel Select value for the "New Sandbox" option (execution_target=managed_sandbox). */
const SANDBOX_HOST = "__sandbox__";

// The nested-dropdown dismiss guard now lives in a dependency-free module so
// other dialogs (project settings) can reuse it without pulling this file's
// module graph. Re-exported here to keep existing imports and tests stable.
export { isBackdropOverlay, isInsidePopper, shouldGuardDialogDismiss };
