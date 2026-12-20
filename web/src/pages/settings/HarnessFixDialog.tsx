// Modified for Triune.
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CircleIcon, Loader2Icon } from "lucide-react";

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
import {
  DEEPSEEK_HARNESS_ID,
  DEEPSEEK_NODE_REQUIREMENT,
  harnessAuthableOnHost,
  harnessCredentialFamily,
  harnessInstallableOnHost,
  harnessLoginOnHost,
  isCodexHarness,
  manualSetupCommand,
  useResolvedSetupSteps,
  type HarnessCredentialKind,
} from "@/lib/harnessSetup";
import { ApiError } from "@/lib/sessionsApi";
import { cn } from "@/lib/utils";
import { HarnessCredentialForm } from "@/shell/HarnessCredentialForm";
import { HarnessLogin, SetupCommandRow } from "@/shell/HarnessLogin";

export type HarnessFixMode = "reconfigure" | "update" | "install";

export interface HarnessFixResult {
  configuredHarnesses: Record<string, boolean | string>;
  credentialKind?: HarnessCredentialKind;
  version?: string;
  gatewayInference?: Record<string, boolean> | null;
}

export interface HarnessFixDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: HarnessFixMode;
  host: Host;
  harness: string;
  harnessLabel: string;
  onFixed: (result: HarnessFixResult) => void;
}

type Phase = "install" | "progress" | "manual" | "setup" | "login" | "isaac" | "error";

export function HarnessFixDialog(props: HarnessFixDialogProps) {
  const { open, onOpenChange, mode, host, harness, harnessLabel, onFixed } = props;
  const hostId = host.host_id;
  const hostName = host.name;
  const queryClient = useQueryClient();
  const { mutateAsync: installHarness } = useInstallHarness(hostId, mode === "update");
  const info = useServerInfo();
  const steps = useResolvedSetupSteps(harness, host);
  const install = steps.find((step) => step.kind === "install");
  const auth = steps.find((step) => step.kind === "auth");
  const slug = harnessLoginOnHost(info, host, auth);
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
    mode === "reconfigure" || (mode === "install" && !installable && !install && auth)
      ? "setup"
      : !installable
        ? "manual"
        : mode === "update"
          ? "progress"
          : "install";
  const [phase, setPhase] = useState<Phase>(initialPhase);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  const runId = useRef(0);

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
      if (availability === true && !(mode === "install" && auth?.status_key === null)) {
        finish(result.configured_harnesses, undefined, result.version, result.gateway_inference);
        return;
      }
      setVersion(result.version);
      setPhase(
        availability === "binary-missing" ||
          availability === "version-too-low" ||
          availability === false
          ? "manual"
          : "setup",
      );
    } catch (reason) {
      if (runId.current !== id) return;
      setError(reason instanceof Error ? reason.message : "The installer did not respond.");
      setPhase("error");
    }
  };
  const startRef = useRef(start);
  startRef.current = start;

  useEffect(() => {
    if (!open) return;
    const id = ++runId.current;
    setError("");
    setVersion(null);
    setChecking(false);
    setPhase(initialPhase);
    if (initialPhase === "progress") {
      // Only the surviving Strict Mode effect may start the installer.
      queueMicrotask(() => {
        if (runId.current === id) void startRef.current();
      });
    }
    return () => {
      runId.current += 1;
    };
  }, [harness, hostId, initialPhase, mode, open]);

  const setOpen = (nextOpen: boolean) => {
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
    if (!refreshed) throw new Error(`${hostName} is no longer connected.`);
    return {
      configured_harnesses: refreshed.configured_harnesses ?? {},
      gateway_inference: refreshed.gateway_inference ?? null,
    };
  };

  const checkAgain = async () => {
    if (checking || !canCheck) return;
    const id = ++runId.current;
    setChecking(true);
    setError("");
    try {
      let result;
      try {
        result = await refreshHarnessesOnHost(hostId);
      } catch (reason) {
        if (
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
      if (
        (phase === "manual" || phase === "error") &&
        (availability === "needs-auth" ||
          (availability === true && mode === "install" && auth?.status_key === null))
      ) {
        setPhase("setup");
      } else if (availability === true) {
        const kind = result.gateway_inference?.[harness]
          ? "isaac"
          : canStore && (phase === "login" || (phase === "setup" && loginCommand))
            ? "personal"
            : undefined;
        finish(result.configured_harnesses, kind, version, result.gateway_inference);
      } else {
        setError(
          availability === "needs-auth"
            ? `Still not signed in on ${hostName}.`
            : `${harnessLabel} still isn’t ready on ${hostName}.`,
        );
      }
    } catch (reason) {
      if (runId.current === id)
        setError(reason instanceof Error ? reason.message : "Couldn’t check readiness.");
    } finally {
      if (runId.current === id) setChecking(false);
    }
  };

  const signIn = () => {
    setError("");
    setPhase("login");
  };
  const title =
    phase === "progress"
      ? `${mode === "update" ? "Updating" : "Installing"} ${harnessLabel}…`
      : phase === "install"
        ? `Install ${harnessLabel}`
        : phase === "error"
          ? `Couldn’t ${mode} ${harnessLabel}`
          : phase === "manual" && mode === "update"
            ? `Update ${harnessLabel} on ${hostName}`
            : phase === "isaac"
              ? `Set up Isaac for ${harnessLabel} on ${hostName}`
              : phase !== "manual" && (slug || loginCommand)
                ? `Sign in to ${harnessLabel} on ${hostName}`
                : `Set up ${harnessLabel} on ${hostName}`;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className={cn(
          "max-h-[90dvh] gap-0 overflow-y-auto rounded-[20px] p-0",
          phase === "login" ? "sm:max-w-3xl" : "sm:max-w-[440px]",
        )}
      >
        <DialogHeader className="px-6 pt-6 pb-4">
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-4 px-6 pb-2">
          {phase === "install" ? (
            <DialogDescription>
              Install {harnessLabel} on {hostName}.
            </DialogDescription>
          ) : phase === "progress" ? (
            <ProgressState mode={mode} hostName={hostName} harnessLabel={harnessLabel} />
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
            <HarnessLogin
              hostId={hostId}
              slug={slug}
              onExit={(completed) => {
                setPhase("setup");
                if (completed) void checkAgain();
                else setError("Sign-in was interrupted. Retry or use the host command.");
              }}
            />
          ) : (
            <>
              {mode === "update" && (
                <p role="status" className="text-sm text-muted-foreground">
                  {harnessLabel} was updated but still needs to be set up on {hostName}.
                </p>
              )}
              {canStore ? (
                <HarnessCredentialForm
                  key={JSON.stringify([hostId, harness])}
                  harness={harness}
                  label={harnessLabel}
                  host={host}
                  command={loginCommand}
                  onSignIn={slug ? signIn : undefined}
                  disabled={checking}
                  onDone={(result) =>
                    finish(result.configured_harnesses, undefined, version, undefined, false)
                  }
                />
              ) : (
                <>
                  <DialogDescription>
                    {auth?.detail && !/(omni|omnigent|triune) setup/i.test(auth.detail)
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
                  {loginCommand && (
                    <SetupCommandRow command={loginCommand} label="Copy login command" />
                  )}
                </>
              )}
              {harnessCredentialFamily(harness) && (
                <Button
                  variant="link"
                  className="self-start"
                  disabled={checking}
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

        <DialogFooter className="mx-0 -mb-0 mt-4 rounded-none border-t border-border px-6 py-4">
          {phase === "login" || phase === "isaac" ? (
            <Button
              variant="outline"
              disabled={checking}
              onClick={() => {
                setError("");
                setPhase("setup");
              }}
            >
              Back
            </Button>
          ) : (
            <Button variant="outline" onClick={() => setOpen(false)}>
              {phase === "install" ? "Cancel" : "Close"}
            </Button>
          )}
          {canCheck && phase !== "install" && phase !== "progress" && phase !== "login" && (
            <Button variant="outline" disabled={checking} onClick={() => void checkAgain()}>
              {checking ? "Checking…" : "Check again"}
            </Button>
          )}
          {(phase === "install" || phase === "error") && (
            <Button disabled={checking} onClick={() => void start()}>
              {phase === "install" ? "Install" : "Try again"}
            </Button>
          )}
        </DialogFooter>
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
