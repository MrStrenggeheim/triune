// Modified for Triune.
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeftIcon, CircleIcon, Loader2Icon } from "lucide-react";

import { HeaderActionButton } from "@/components/HeaderActionButton";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { showToast } from "@/components/ui/toast";
import { fetchHosts, refreshHarnessesOnHost, useInstallHarness, type Host } from "@/hooks/useHosts";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled } from "@/lib/capabilities";
import { checkClaudeMachineLogin, hostSupportsHarnessAccounts } from "@/lib/harnessAccountBinding";
import { useViewerId } from "@/hooks/useViewerId";
import {
  DEEPSEEK_HARNESS_ID,
  DEEPSEEK_NODE_REQUIREMENT,
  harnessAuthableOnHost,
  harnessCredentialFamily,
  harnessInstallableOnHost,
  harnessLoginOnHost,
  harnessReadinessOnHost,
  isCodexHarness,
  manualSetupCommand,
  usesManagedCliInstaller,
  useResolvedSetupSteps,
  type HarnessCredentialKind,
} from "@/lib/harnessSetup";
import { ApiError } from "@/lib/sessionsApi";
import { cn } from "@/lib/utils";
import { HarnessCredentialForm } from "@/shell/HarnessCredentialForm";
import { SetupCommandRow } from "@/shell/HarnessLogin";
import { signInAdapter } from "@/shell/harnessSignIn";
import { MachineLogin } from "@/shell/MachineLogin";

export type HarnessFixMode = "setup" | "reconfigure" | "update" | "install";

export interface HarnessFixResult {
  configuredHarnesses: Record<string, boolean | string>;
  credentialKind?: HarnessCredentialKind;
  version?: string;
  gatewayInference?: Record<string, boolean> | null;
}

export interface HarnessFixDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Inside Add, the parent owns the dialog surface and the return to search. */
  onBack?: () => void;
  onSavingChange?: (saving: boolean) => void;
  mode: HarnessFixMode;
  host: Host;
  harness: string;
  harnessLabel: string;
  onFixed: (result: HarnessFixResult) => void;
}

type Phase = "check" | "install" | "progress" | "manual" | "setup" | "login" | "isaac" | "error";

export function HarnessSetupHeader({
  title,
  onBack,
  backLabel = "Back to harnesses",
  busy = false,
}: {
  title: string;
  onBack?: () => void;
  backLabel?: string;
  busy?: boolean;
}) {
  return (
    <DialogHeader className="shrink-0 flex-row items-center gap-2 px-6 pt-6 pb-4">
      {onBack && (
        <HeaderActionButton autoFocus aria-label={backLabel} disabled={busy} onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
        </HeaderActionButton>
      )}
      <DialogTitle className="min-w-0 wrap-anywhere">{title}</DialogTitle>
    </DialogHeader>
  );
}

function setupMode(harness: string, host: Host) {
  switch (harnessReadinessOnHost(harness, host).reason) {
    case "version-too-low":
      return "update";
    case "binary-missing":
    case "unconfigured":
      return "install";
    case "needs-auth":
    case "auth-probe-failed":
      return "reconfigure";
    default:
      return "check";
  }
}

export function HarnessFixDialog(props: HarnessFixDialogProps) {
  const { open, onOpenChange, onBack, onSavingChange, harness, harnessLabel, onFixed } = props;
  const runId = useRef(0);
  const saveId = useRef(0);
  const [saving, setSaving] = useState(false);
  const onPendingChange = useCallback(
    (pending: boolean) => {
      if (pending) saveId.current = ++runId.current;
      setSaving(pending);
      onSavingChange?.(pending);
    },
    [onSavingChange],
  );
  const [checkedHost, setCheckedHost] = useState<Host | null>(null);
  const host = checkedHost ?? props.host;
  const personal = hostSupportsHarnessAccounts(host, useViewerId());
  const mode = checkedHost || props.mode === "setup" ? setupMode(harness, host) : props.mode;
  const hostId = host.host_id;
  const hostName = host.name;
  const queryClient = useQueryClient();
  const { mutateAsync: installHarness } = useInstallHarness(hostId, mode === "update");
  const info = useServerInfo();
  const steps = useResolvedSetupSteps(harness, host);
  const install = steps.find((step) => step.kind === "install");
  const auth = steps.find((step) => step.kind === "auth");
  const managedCli = usesManagedCliInstaller(harness);
  const unverifiedAuth = auth?.status_key === null;
  // A true result for a binary-only probe confirms installation, not sign-in.
  const offerProviderSetup = props.mode !== "update" && (unverifiedAuth || (managedCli && !auth));
  const slug = harnessLoginOnHost(info, host, auth);
  const guided = !!slug && !!signInAdapter(slug);
  const canCheck =
    isFeatureEnabled(info, "harness_install") && host.status === "online" && !host.sandbox_provider;
  const canStore = harnessAuthableOnHost(info, harness, host);
  const installable = harnessInstallableOnHost(info, harness, host, mode === "update");
  const needsNode =
    harness === DEEPSEEK_HARNESS_ID && host.configured_harnesses?.[harness] === "version-too-low";
  const installCommand = needsNode ? null : manualSetupCommand(install, mode === "update");
  const loginCommand =
    isCodexHarness(harness) && (!auth?.command || auth.command === "codex login")
      ? "codex login --device-auth"
      : manualSetupCommand(auth);
  const initialPhase: Phase =
    mode === "check"
      ? "check"
      : mode === "reconfigure" || (mode === "install" && !installable && !install && auth)
        ? "setup"
        : !installable
          ? "manual"
          : props.mode === "update" && !checkedHost && !managedCli
            ? "progress"
            : "install";
  const [phase, setPhase] = useState<Phase>(initialPhase);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [version, setVersion] = useState<string | null>(null);

  const finish = (
    configuredHarnesses: Record<string, boolean | string>,
    credentialKind?: HarnessCredentialKind,
    installedVersion = version,
    gatewayInference?: Record<string, boolean> | null,
    announce = true,
  ) => {
    onFixed({
      configuredHarnesses,
      credentialKind,
      ...(installedVersion ? { version: installedVersion } : {}),
      ...(gatewayInference !== undefined ? { gatewayInference } : {}),
    });
    if (announce) {
      const label = `${harnessLabel}${installedVersion ? ` ${installedVersion}` : ""}`;
      showToast(
        auth?.status_key === null
          ? `${label} is available on ${hostName}. The host can’t verify provider sign-in.`
          : `${label} is ready on ${hostName}`,
      );
    }
    onOpenChange(false);
  };

  const start = async () => {
    if (!installable) return;
    const id = ++runId.current;
    setError("");
    setPhase("progress");
    try {
      const result = await installHarness(harness);
      if (runId.current !== id) return;
      const availability = result.configured_harnesses[harness];
      if (availability === true && !offerProviderSetup) {
        finish(result.configured_harnesses, undefined, result.version, result.gateway_inference);
        return;
      }
      setVersion(result.version);
      if (
        availability === "needs-auth" ||
        availability === "auth-probe-failed" ||
        availability === true
      ) {
        setPhase("setup");
      } else if (
        availability === "binary-missing" ||
        availability === "version-too-low" ||
        availability === false
      ) {
        setPhase("manual");
        if (managedCli) setError(`Couldn’t verify the installed executable on ${hostName}.`);
      } else {
        // A missing or failed probe gives no evidence that login is the next step.
        setPhase("check");
        await checkAgain("check", result.version);
      }
    } catch (reason) {
      if (runId.current !== id) return;
      setError(reason instanceof Error ? reason.message : "The installer did not respond.");
      setPhase("error");
    }
  };

  const setOpen = (nextOpen: boolean) => {
    if (!nextOpen && saving) return;
    if (!nextOpen) runId.current += 1;
    onOpenChange(nextOpen);
  };

  const refetchReadinessFromHosts = async () => {
    await queryClient.invalidateQueries({ queryKey: ["hosts"] });
    const hosts = await queryClient.fetchQuery({
      queryKey: ["hosts", { includeSandbox: false }],
      queryFn: () => fetchHosts(false),
      staleTime: 0,
    });
    const refreshed = hosts.find((candidate) => candidate.host_id === hostId);
    if (refreshed?.status !== "online") throw new Error(`${hostName} is no longer connected.`);
    return {
      configured_harnesses: refreshed.configured_harnesses ?? {},
      gateway_inference: refreshed.gateway_inference ?? null,
    };
  };

  const checkAgain = async (
    from = phase,
    installedVersion = version,
    saveName?: () => Promise<void>,
  ) => {
    if (checking || saving || !canCheck) return;
    const id = ++runId.current;
    setChecking(true);
    setError("");
    try {
      let result;
      try {
        result = await refreshHarnessesOnHost(hostId);
      } catch (reason) {
        if (
          !personal &&
          reason instanceof ApiError &&
          (reason.code === "refresh_unsupported" || reason.status === 504)
        ) {
          result = await refetchReadinessFromHosts();
        } else {
          throw reason;
        }
      }
      if (runId.current !== id) return;
      const availability = result.configured_harnesses[harness];
      if (availability === "auth-probe-failed") {
        setPhase("setup");
        setError(`Couldn’t verify sign-in on ${hostName}. Check again or sign in again.`);
        return;
      }
      if (
        (from === "manual" || from === "error" || from === "check") &&
        (availability === "needs-auth" || (availability === true && offerProviderSetup))
      ) {
        setPhase("setup");
      } else if (availability === true) {
        if (
          personal &&
          harness === "claude-native" &&
          (from === "login" || from === "setup") &&
          !result.gateway_inference?.[harness]
        ) {
          const signedIn = await checkClaudeMachineLogin(hostId);
          if (runId.current !== id) return;
          if (!signedIn) {
            setError(`Still not signed in on ${hostName}.`);
            return;
          }
        }
        if (saveName && !unverifiedAuth && !result.gateway_inference?.[harness]) {
          await saveName();
          if (runId.current !== id) return;
        }
        const kind = result.gateway_inference?.[harness]
          ? "isaac"
          : canStore && (from === "login" || (from === "setup" && loginCommand))
            ? "personal"
            : undefined;
        finish(result.configured_harnesses, kind, installedVersion, result.gateway_inference);
      } else if (availability === "needs-auth") {
        setError(`Still not signed in on ${hostName}.`);
      } else {
        const nextHost = { ...host, configured_harnesses: result.configured_harnesses };
        const nextMode = setupMode(harness, nextHost);
        if (nextMode === "check") {
          setPhase(managedCli && mode !== "check" && installCommand ? "manual" : "check");
          setError(
            `Couldn’t verify ${harnessLabel}. Check the executable and reconnect ${hostName}, then check again.`,
          );
        } else if (nextMode !== mode) {
          // A prerequisite can change the operation and the host's install eligibility.
          setCheckedHost(nextHost);
        } else {
          setPhase(installable ? "install" : "manual");
          setError(`${harnessLabel} still isn’t ready on ${hostName}.`);
        }
      }
    } catch (reason) {
      if (runId.current === id)
        setError(reason instanceof Error ? reason.message : "Couldn’t check readiness.");
    } finally {
      if (runId.current === id) setChecking(false);
    }
  };

  const initialAction = useRef({ start, checkAgain });
  initialAction.current = { start, checkAgain };
  useEffect(() => {
    if (!open) return;
    const id = ++runId.current;
    setError("");
    setVersion(null);
    setChecking(false);
    setPhase(initialPhase);
    // Only the surviving Strict Mode effect may check or run an explicit Update.
    queueMicrotask(() => {
      if (runId.current !== id) return;
      if (initialPhase === "check") void initialAction.current.checkAgain();
      if (initialPhase === "progress") void initialAction.current.start();
    });
    return () => {
      runId.current += 1;
    };
  }, [open, initialPhase, harness, hostId, mode]);

  const signIn = () => {
    if (checking || saving) return;
    runId.current += 1;
    setError("");
    setPhase("login");
  };
  const title =
    phase === "progress"
      ? `${mode === "update" ? "Updating" : "Installing"} ${harnessLabel}…`
      : phase === "install"
        ? `${mode === "update" ? "Update" : "Install"} ${harnessLabel}`
        : phase === "error"
          ? `Couldn’t ${mode} ${harnessLabel}`
          : phase === "manual" && mode === "update"
            ? `Update ${harnessLabel} on ${hostName}`
            : phase === "isaac"
              ? `Set up Isaac for ${harnessLabel} on ${hostName}`
              : phase !== "manual" && (slug || loginCommand)
                ? `Sign in to ${harnessLabel} on ${hostName}`
                : `Set up ${harnessLabel} on ${hostName}`;

  const contents = (
    <>
      <HarnessSetupHeader
        title={onBack || props.mode === "setup" ? `Set up ${harnessLabel}` : title}
        onBack={onBack}
        busy={saving || checking || phase === "progress"}
      />
      <div
        className="min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain wrap-anywhere"
        data-harness-login={phase === "login" || undefined}
      >
        <div
          className={cn("flex min-w-0 flex-col px-6 pb-2", phase === "login" ? "gap-2" : "gap-4")}
        >
          {phase === "check" ? (
            <DialogDescription>
              Check whether {harnessLabel} is ready on {hostName} before choosing a setup step.
            </DialogDescription>
          ) : phase === "install" ? (
            <DialogDescription>
              {mode === "update" ? "Update" : "Install"} {harnessLabel} on {hostName}.
              {managedCli && (
                <>
                  {" "}
                  Triune will verify the executable in <code>~/.local/bin</code>.
                </>
              )}
            </DialogDescription>
          ) : phase === "progress" ? (
            <ProgressState
              mode={mode === "update" ? "update" : "install"}
              hostName={hostName}
              harnessLabel={harnessLabel}
            />
          ) : phase === "manual" || phase === "error" ? (
            <>
              <DialogDescription>
                {needsNode
                  ? `Install ${DEEPSEEK_NODE_REQUIREMENT} on ${hostName}, then check again.`
                  : installCommand
                    ? `Run this in a terminal on ${hostName}, then check again.`
                    : mode === "update"
                      ? `Update ${harnessLabel} on ${hostName} using its original installer or package manager.`
                      : install?.action === "command" && install.detail
                        ? install.detail
                        : `Install ${harnessLabel} on ${hostName} and make its executable available on the host’s PATH.`}
              </DialogDescription>
              {installCommand && (
                <SetupCommandRow command={installCommand} label={`Copy ${mode} command`} />
              )}
            </>
          ) : phase === "isaac" ? (
            <>
              <DialogDescription>Run this in a terminal on {hostName}.</DialogDescription>
              <SetupCommandRow command="triune setup" label="Copy triune setup" />
              <p className="text-sm text-muted-foreground">
                Select {harnessLabel}, then Add a credential and Databricks — workspace. Complete
                the workspace sign-in.
              </p>
            </>
          ) : phase === "login" && slug && open ? (
            <MachineLogin
              host={host}
              harness={harness}
              slug={slug}
              onExit={(completed, saveName) => {
                setPhase("setup");
                if (completed) void checkAgain("login", version, saveName);
                else setError("Sign-in was interrupted. Retry or use the host command.");
              }}
            />
          ) : (
            <>
              {unverifiedAuth ? (
                <p role="status" className="text-sm text-muted-foreground">
                  {harnessLabel} is installed on {hostName}. The host can’t verify provider sign-in.
                </p>
              ) : (
                mode === "update" && (
                  <p role="status" className="text-sm text-muted-foreground">
                    {harnessLabel} was updated but still needs to be set up on {hostName}.
                  </p>
                )
              )}
              {canStore ? (
                <HarnessCredentialForm
                  key={JSON.stringify([hostId, harness])}
                  harness={harness}
                  label={harnessLabel}
                  host={host}
                  command={guided && !error ? null : loginCommand}
                  onSignIn={slug ? signIn : undefined}
                  onPendingChange={onPendingChange}
                  disabled={checking || saving}
                  onDone={(result) => {
                    if (saveId.current === runId.current)
                      finish(result.configured_harnesses, undefined, version, undefined, false);
                  }}
                />
              ) : (
                <>
                  <DialogDescription>
                    {guided
                      ? `Continue in your browser to sign in on ${hostName}.`
                      : auth?.detail && !/(omni|omnigent|triune) setup/i.test(auth.detail)
                        ? auth.detail
                        : loginCommand
                          ? `Run this in a terminal on ${hostName} and follow the sign-in prompts.`
                          : `Open ${harnessLabel} on ${hostName} and configure its provider credentials.`}
                  </DialogDescription>
                  {slug && (
                    <Button className="self-start" disabled={checking} onClick={signIn}>
                      Sign in to {harnessLabel}
                    </Button>
                  )}
                  {loginCommand && ((!guided && !managedCli) || !slug || error) && (
                    <SetupCommandRow command={loginCommand} label="Copy login command" />
                  )}
                </>
              )}
              {harnessCredentialFamily(harness) && (
                <Button
                  variant="link"
                  className="self-start"
                  disabled={saving || checking}
                  onClick={() => {
                    setError("");
                    setPhase("isaac");
                  }}
                >
                  Use Isaac (Databricks Unity Gateway)
                </Button>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="break-words text-sm text-destructive">
              {error}
            </p>
          )}
        </div>

        <DialogFooter
          className={cn(
            "mx-0 -mb-0 rounded-none border-t border-border px-6",
            phase === "login" ? "sticky bottom-0 z-10 bg-popover py-2" : "mt-4 py-4",
          )}
        >
          {phase === "login" || phase === "isaac" ? (
            <Button
              variant="outline"
              disabled={checking}
              onClick={() => {
                runId.current += 1;
                setError("");
                setPhase("setup");
              }}
            >
              Cancel
            </Button>
          ) : (
            <Button
              variant="outline"
              disabled={saving}
              onClick={() => (phase === "install" && onBack ? onBack() : setOpen(false))}
            >
              {phase === "install" ? "Cancel" : "Close"}
            </Button>
          )}
          {canCheck && phase !== "install" && phase !== "progress" && phase !== "login" && (
            <Button
              variant="outline"
              disabled={checking || saving}
              onClick={() => void checkAgain()}
            >
              {checking ? "Checking…" : "Check again"}
            </Button>
          )}
          {(phase === "install" || phase === "error") && (
            <Button disabled={checking} onClick={() => void start()}>
              {phase === "error" ? "Try again" : mode === "update" ? "Update" : "Install"}
            </Button>
          )}
        </DialogFooter>
      </div>
    </>
  );
  if (onBack) return contents;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        showCloseButton={!saving}
        className={cn(
          "flex max-h-[90dvh] flex-col gap-0 overflow-hidden rounded-[20px] p-0",
          phase === "login" ? "sm:max-w-3xl" : "sm:max-w-[440px]",
        )}
      >
        {contents}
      </DialogContent>
    </Dialog>
  );
}

function ProgressState({
  mode,
  hostName,
  harnessLabel,
}: {
  mode: HarnessFixMode;
  hostName: string;
  harnessLabel: string;
}) {
  const installing =
    mode === "update"
      ? `Installing the latest version on ${hostName}`
      : `Installing ${harnessLabel} on ${hostName}`;
  return (
    <>
      <DialogDescription>
        {mode === "update"
          ? `Updating ${harnessLabel} on ${hostName}.`
          : `Installing ${harnessLabel} on ${hostName}.`}{" "}
        This can take a few minutes.
      </DialogDescription>
      <Steps
        rows={[
          [installing, "active"],
          [`Checking ${harnessLabel}`, "pending"],
        ]}
      />
    </>
  );
}

function Steps({ rows }: { rows: [string, "active" | "pending"][] }) {
  return (
    <div className="flex flex-col gap-2.5">
      {rows.map(([label, status]) => (
        <div
          key={label}
          className={cn(
            "flex items-center gap-2.5 text-ui",
            status === "pending" && "text-muted-foreground",
          )}
        >
          {status === "active" ? (
            <Loader2Icon aria-label="In progress" className="size-4 animate-spin" />
          ) : (
            <CircleIcon className="size-3 fill-muted text-muted" />
          )}
          <span>{label}</span>
        </div>
      ))}
    </div>
  );
}
