// Modified for Triune.
import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { CircleCheckIcon, CircleDashedIcon, InfoIcon } from "lucide-react";

import { OperationStatus } from "@/components/ui/loading";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { showToast } from "@/components/ui/toast";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled } from "@/lib/capabilities";
import { checkClaudeMachineLogin, hostSupportsHarnessAccounts } from "@/lib/harnessAccountBinding";
import { getCurrentUserId } from "@/lib/identity";
import {
  useHosts,
  useInstallHarness,
  useInstallingHarnesses,
  useRefreshHarnesses,
  type Host,
} from "@/hooks/useHosts";
import {
  DEEPSEEK_HARNESS_ID,
  DEEPSEEK_NODE_REQUIREMENT,
  harnessAuthableOnHost,
  harnessInstallableOnHost,
  harnessLoginOnHost,
  harnessReadinessOnHost,
  isNativeCursorHarness,
  manualSetupCommand,
  usesManagedCliInstaller,
  useResolvedSetupSteps,
  type ResolvedSetupStep,
} from "@/lib/harnessSetup";
import { ApiError } from "@/lib/sessionsApi";
import { HarnessCredentialForm } from "@/shell/HarnessCredentialForm";
import { signInAdapter } from "@/shell/harnessSignIn";
import { SetupCommandRow } from "@/shell/HarnessLogin";
import { MachineLogin } from "@/shell/MachineLogin";

/** A read-only reminder for the composer and picker when UI setup is unavailable. */
export function ManualHarnessHint({
  harness,
  name,
  hostName,
  reason,
}: {
  harness: string | null | undefined;
  name: string | undefined;
  hostName: string | undefined;
  reason: string | null;
}) {
  const steps = useResolvedSetupSteps(harness);
  const install = steps.find((step) => step.kind === "install");
  const auth = steps.find((step) => step.kind === "auth");
  const update = reason === "version-too-low";
  const label = name ?? harness ?? "this agent";
  const machine = hostName ?? "the selected host";
  const cursor = !!harness && isNativeCursorHarness(harness);
  const command = manualSetupCommand(install, update);
  const login = manualSetupCommand(auth) ?? (cursor ? "cursor-agent login" : null);
  const providerHint =
    harness === DEEPSEEK_HARNESS_ID
      ? "Ask the administrator to enable harness_install, then save a DeepSeek API key in Settings → Harnesses."
      : auth?.action === "auth" && !login
        ? `Run triune setup, select ${label}, then Add a credential and choose a provider.`
        : auth?.detail;

  if (harness?.startsWith("acp:")) {
    return (
      <>
        Open Settings → Harnesses to configure {label} on {machine}.
      </>
    );
  }
  if (update && harness === DEEPSEEK_HARNESS_ID)
    return (
      <>
        Install {DEEPSEEK_NODE_REQUIREMENT} on {machine} to use {label}.
      </>
    );
  if (update)
    return (
      <>
        Update {label} on {machine}
        {command ? (
          <>
            {" "}
            with <code className="break-all">{command}</code>
          </>
        ) : (
          " using its original package manager or installer"
        )}
        .
      </>
    );
  if (reason === "auth-probe-failed") {
    return (
      <>
        Couldn’t verify {label} sign-in on {machine}. Check sign-in or sign in again.
      </>
    );
  }
  if (reason === "needs-auth" || (!install && auth && !cursor)) {
    return (
      <>
        Sign in to {label} on {machine}.{" "}
        {login && (
          <>
            Run <code className="break-all">{login}</code>.{" "}
          </>
        )}
        {providerHint}
      </>
    );
  }
  if (reason === "binary-missing" || cursor || command) {
    return (
      <>
        Install {cursor ? "Cursor CLI" : label} on {machine}
        {command ? (
          <>
            {" "}
            with <code className="break-all">{command}</code>
          </>
        ) : cursor ? (
          " from cursor.com/install"
        ) : (
          ""
        )}
        .
        {login && (
          <>
            {" "}
            Then run <code className="break-all">{login}</code>.
          </>
        )}
        {(!login || auth?.status_key === null) && providerHint && <> {providerHint}</>}
      </>
    );
  }
  return (
    <>
      Check that {label} is installed and signed in on {machine}, then reconnect the Triune host.
    </>
  );
}

export function HarnessSetupDialog({
  open,
  onOpenChange,
  agentName,
  harness,
  host: hostProp,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentName: string | undefined;
  harness: string | null;
  host: Host | undefined | null;
}) {
  const info = useServerInfo();
  // Re-resolve the host LIVE from the hosts query rather than trusting the
  // snapshot passed at open time: a successful install / credential write
  // patches the ["hosts"] cache, and the dialog must reflect that (flip ✓)
  // without being closed and reopened. Falls back to the snapshot while the
  // query is loading.
  const { data: hosts, refetch } = useHosts({ refetchOnFocus: true });
  const host = hosts ? hosts.find((h) => h.host_id === hostProp?.host_id) : hostProp;
  const update = !!harness && host?.configured_harnesses?.[harness] === "version-too-low";
  const install = useInstallHarness(host?.host_id ?? "", update);
  const refresh = useRefreshHarnesses();
  const verifyLogin = useMutation({
    mutationFn: (hostId: string) => checkClaudeMachineLogin(hostId),
  });
  const checking = refresh.isPending || verifyLogin.isPending;
  const canCheck =
    isFeatureEnabled(info, "harness_install") &&
    host?.status === "online" &&
    !host.sandbox_provider;
  const steps = useResolvedSetupSteps(harness, host);
  const managedCli = !!harness && usesManagedCliInstaller(harness);
  const installStep = steps.find((step) => step.kind === "install");
  const authStep = steps.find((step) => step.kind === "auth");
  const readiness = harnessReadinessOnHost(harness, host);
  const needsCheck =
    readiness.reason === "probe-failed" ||
    readiness.reason === "readiness-error" ||
    readiness.reason === "readiness-unknown";
  const installable = harnessInstallableOnHost(info, harness, host, update);
  const authable = harnessAuthableOnHost(info, harness, host);
  const name = agentName ?? harness ?? "this agent";
  const installComplete = steps.every((step) => step.kind !== "install" || step.status === "done");
  const allDone =
    host?.status === "online" && steps.length > 0 && steps.every((step) => step.status === "done");
  const installedOnly = readiness.reason === "ready" && authStep?.status_key === null;
  const login = harnessLoginOnHost(info, host, authStep);
  const guided = !!login && !!signInAdapter(login);
  const [activeLogin, setActiveLogin] = useState<string | null>(null);
  const [failedLogin, setFailedLogin] = useState<string | null>(null);
  const [savingCredential, setSavingCredential] = useState(false);
  const loginKey = JSON.stringify([host?.host_id, harness, login]);
  const signingIn = login && activeLogin === loginKey && open;
  useEffect(() => {
    if (!open || activeLogin !== loginKey) setActiveLogin(null);
    if (!open || failedLogin !== loginKey) setFailedLogin(null);
  }, [open, loginKey, activeLogin, failedLogin]);

  const checkAgain = (afterLogin = false, saveName?: () => Promise<void>) => {
    if (!canCheck || checking || savingCredential || !harness) return;
    const personal = host.harness_accounts && hostSupportsHarnessAccounts(host, getCurrentUserId());
    const refreshHost = () =>
      refresh.mutate(host.host_id, {
        onSuccess: (result) => {
          if (result.configured_harnesses[harness] !== true) {
            if (afterLogin) setFailedLogin(loginKey);
            if (!needsCheck) showToast(`${name} still needs setup on ${host.name}.`);
          } else if (authStep?.status_key === null) {
            showToast(
              `${name} is available on ${host.name}. The host can’t verify provider sign-in.`,
            );
          } else if (!result.gateway_inference?.[harness]) {
            void saveName?.();
          }
        },
        onError: (reason) => {
          if (afterLogin) setFailedLogin(loginKey);
          if (
            !personal &&
            reason instanceof ApiError &&
            (reason.code === "refresh_unsupported" || reason.status === 504)
          ) {
            void refetch().then(({ error }) => {
              if (error) showToast(error.message, { duration: 0 });
            });
          } else showToast(reason.message, { duration: 0 });
        },
      });
    if (
      personal &&
      harness === "claude-native" &&
      (afterLogin || readiness.reason === "auth-probe-failed" || readiness.reason === "needs-auth")
    ) {
      verifyLogin.mutate(host.host_id, {
        onSuccess: (signedIn) => {
          if (signedIn) refreshHost();
          else showToast(`Still not signed in on ${host.name}.`);
        },
        onError: () => showToast(`Couldn’t verify sign-in on ${host.name}.`),
      });
    } else refreshHost();
  };

  // Start after Strict Mode has replayed the mount so the surviving mutation
  // observer sees the result and releases the pending state.
  const checkRef = useRef(checkAgain);
  checkRef.current = checkAgain;
  useEffect(() => {
    if (!open || !canCheck || !harness || !needsCheck) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) checkRef.current();
    });
    return () => {
      cancelled = true;
    };
  }, [open, canCheck, harness, host?.host_id, needsCheck]);

  // The dialog can switch targets while installations are still pending.
  // Read every pending mutation, since one observer remembers only the latest.
  const installing = useInstallingHarnesses(host?.host_id ?? "");
  const installingThisHarness = !!harness && installing.has(harness);
  const installFailed =
    install.variables === harness &&
    (install.isError || (install.isSuccess && (!installComplete || needsCheck)));
  const manualCommand =
    installFailed && managedCli ? manualSetupCommand(installStep, update) : null;

  const startInstall = (h: string) => {
    // useInstallHarness updates the cache even when a later call replaces these callbacks.
    install.mutate(h, {
      onSuccess: (result) => {
        // The install succeeded, but the harness may still need a credential
        // (e.g. Codex → "needs-auth"): key the toast on the refreshed readiness
        // so it doesn't claim "ready" while a sign-in row is still showing.
        const availability = result.configured_harnesses[h];
        if (availability !== true && availability !== "needs-auth") return;
        const ready = availability === true && authStep?.status_key !== null;
        showToast(
          ready
            ? `${name} is ready on ${host?.name}.`
            : `${name} ${update ? "updated" : "installed"} on ${host?.name} — one more step to finish setup.`,
        );
      },
      onError: (err) =>
        showToast(`Couldn't ${update ? "update" : "install"} ${name}: ${err.message}`, {
          duration: 0,
        }),
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && savingCredential) return;
        if (!next) setActiveLogin(null);
        onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={!savingCredential}
        className={
          signingIn
            ? "max-h-[90dvh] auto-rows-max overflow-y-auto overscroll-contain scroll-pb-24 wrap-anywhere sm:max-w-3xl"
            : "max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        }
        data-testid="harness-setup-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            Set up {name} on {host?.name ?? hostProp?.name}
          </DialogTitle>
          {allDone && (
            <DialogDescription>
              {name} is ready on {host?.name}.
            </DialogDescription>
          )}
          {installedOnly && !signingIn && (
            <DialogDescription>
              {name} is installed on {host?.name}. The host can’t verify provider sign-in.
            </DialogDescription>
          )}
        </DialogHeader>

        {!host || host.status !== "online" ? (
          <DialogDescription>
            Reconnect {hostProp?.name ?? "the selected host"} to continue setup.
          </DialogDescription>
        ) : needsCheck ? (
          refresh.isPending || (canCheck && refresh.isIdle) ? (
            <OperationStatus>
              Checking {name} on {host.name}…
            </OperationStatus>
          ) : (
            <>
              <DialogDescription>
                Couldn’t verify {name} on {host.name}.{" "}
                {manualCommand
                  ? "Run this command there, then check again."
                  : "Check the executable and reconnect the host, then check again."}
              </DialogDescription>
              {manualCommand && (
                <SetupCommandRow
                  command={manualCommand}
                  label={update ? "Copy update command" : "Copy install command"}
                />
              )}
            </>
          )
        ) : signingIn && login ? (
          <MachineLogin
            host={host}
            harness={harness}
            slug={login}
            onExit={(completed, saveName) => {
              setActiveLogin(null);
              if (completed) checkAgain(true, saveName);
              else {
                setFailedLogin(loginKey);
                showToast("Sign-in was interrupted. Retry or use the host command.", {
                  duration: 0,
                });
              }
            }}
          />
        ) : steps.length ? (
          <ul className="flex flex-col gap-3 py-1">
            {steps.map((step) => (
              <SetupStepRow
                key={JSON.stringify([host?.host_id, harness, step.kind])}
                step={step}
                label={name}
                installable={installable}
                authable={authable}
                installComplete={installComplete}
                installing={installingThisHarness}
                installFailed={installFailed}
                guided={guided}
                hideLoginCommand={(guided || (managedCli && !!login)) && failedLogin !== loginKey}
                busy={checking || savingCredential}
                onPendingChange={setSavingCredential}
                update={update}
                host={host}
                onInstall={startInstall}
                onSignIn={
                  login && installComplete && !checking
                    ? () => {
                        setFailedLogin(null);
                        setActiveLogin(loginKey);
                      }
                    : undefined
                }
              />
            ))}
          </ul>
        ) : (
          <p className="py-1 text-ui text-muted-foreground" data-testid="harness-setup-empty">
            No setup instructions are available for {name}. Check the Triune version on {host?.name}{" "}
            and reconnect the host.
          </p>
        )}

        <DialogFooter className={signingIn ? "sticky bottom-0 z-10 bg-popover" : undefined}>
          <Button
            type="button"
            variant="outline"
            disabled={savingCredential}
            onClick={() => (signingIn ? setActiveLogin(null) : onOpenChange(false))}
          >
            {signingIn ? "Cancel" : allDone || installedOnly ? "Done" : "Close"}
          </Button>
          {!signingIn && !allDone && !installingThisHarness && canCheck && (
            <Button
              type="button"
              variant="outline"
              loading={checking}
              disabled={savingCredential}
              onClick={() => checkAgain()}
            >
              {readiness.reason === "auth-probe-failed" ? "Check sign-in" : "Check again"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Past-tense confirmation shown under a completed step, replacing the
 *  server's future-tense "we'll do X" detail once X is done. */
function doneDetail(kind: string): string {
  if (kind === "install") return "Installed on the host.";
  if (kind === "auth") return "Signed in on the host.";
  return "Done.";
}

function StepIcon({ status }: { status: ResolvedSetupStep["status"] }) {
  if (status === "done") {
    return <CircleCheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-500" />;
  }
  if (status === "unknown") {
    return <InfoIcon className="size-4 shrink-0 text-muted-foreground" />;
  }
  return <CircleDashedIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-500" />;
}

function SetupStepRow({
  step,
  label,
  installable,
  authable,
  installComplete,
  installing,
  installFailed,
  guided,
  hideLoginCommand,
  busy,
  onPendingChange,
  host,
  update,
  onInstall,
  onSignIn,
}: {
  step: ResolvedSetupStep;
  /** Friendly agent/harness name for the credential form's toasts. */
  label: string;
  installable: boolean;
  authable: boolean;
  installComplete: boolean;
  installing: boolean;
  installFailed: boolean;
  guided: boolean;
  hideLoginCommand: boolean;
  busy: boolean;
  onPendingChange: (pending: boolean) => void;
  host: Host | undefined | null;
  update: boolean;
  onSignIn?: () => void;
  onInstall: (harness: string) => void;
}) {
  const done = step.status === "done";
  const isInstall = step.kind === "install";
  const showInstall = isInstall && step.action === "install" && installable;
  const needsNode = isInstall && update && step.harness === DEEPSEEK_HARNESS_ID;
  const command =
    needsNode || (!isInstall && hideLoginCommand)
      ? null
      : manualSetupCommand(step, isInstall && update);
  // A host refresh also advances manual installs. Only expose credential
  // actions once installation has finished, never start login or save a key.
  if (step.kind === "auth" && (!installComplete || installing)) return null;
  const readyForAuth = step.kind === "auth" && !done;
  const showForm = readyForAuth && authable;
  const managedCli = isInstall && usesManagedCliInstaller(step.harness);
  let detail: React.ReactNode = step.detail;
  const unverified =
    readyForAuth && host?.configured_harnesses?.[step.harness] === "auth-probe-failed";
  if (unverified) {
    detail = `Couldn’t verify sign-in on ${host.name}.`;
  } else if (done) {
    detail = doneDetail(step.kind);
  } else if (readyForAuth && guided) {
    detail = null;
  } else if (needsNode) {
    detail = `Install ${DEEPSEEK_NODE_REQUIREMENT} on ${host?.name}.`;
  } else if (managedCli && (installFailed || !showInstall) && command) {
    detail = `Run this command on ${host?.name}, then check again.`;
  } else if (managedCli && showInstall) {
    detail = (
      <>
        Triune will verify the executable in <code>~/.local/bin</code> on {host?.name}.
      </>
    );
  } else if (isInstall && update) {
    detail = `Update the installed version on ${host?.name}.`;
  } else if (
    /(?:omni|omnigent|triune) setup/i.test(step.detail) ||
    (isInstall && !showInstall && step.action === "install" && !command)
  ) {
    detail = `Install ${label} on ${host?.name} and configure its provider credentials.`;
  }

  return (
    <li className="flex min-w-0 flex-col gap-2" data-testid={`harness-setup-step-${step.kind}`}>
      <div className="flex flex-wrap items-start gap-2.5">
        <span className="mt-0.5">
          <StepIcon status={step.status} />
        </span>
        <div className="flex min-w-0 flex-1 basis-36 flex-col gap-1">
          <span className="text-ui font-medium">
            {isInstall && update && !done ? `Update ${label}` : step.title}
          </span>
          {isInstall && installing ? (
            <span data-testid="harness-setup-installing">
              <OperationStatus>
                {update ? "Updating" : "Installing"} on {host?.name}…
              </OperationStatus>
            </span>
          ) : (
            detail && <span className="text-sm text-muted-foreground">{detail}</span>
          )}
        </div>
        {!done && showInstall && (
          <Button
            type="button"
            size="sm"
            loading={installing}
            disabled={busy}
            data-testid="harness-setup-install"
            onClick={() => onInstall(step.harness)}
          >
            {update ? "Update" : "Install"}
          </Button>
        )}
        {readyForAuth && onSignIn && !(guided && showForm) && (
          <Button type="button" size="sm" disabled={busy} onClick={onSignIn}>
            {unverified ? "Sign in again" : "Sign in"}
          </Button>
        )}
      </div>
      {!done &&
        (!showInstall || installFailed) &&
        !showForm &&
        command &&
        (isInstall || installComplete) && (
          <SetupCommandRow
            command={command}
            label={
              isInstall
                ? update
                  ? "Copy update command"
                  : "Copy install command"
                : "Copy login command"
            }
          />
        )}
      {showForm && (
        <div className="ml-7">
          <HarnessCredentialForm
            harness={step.harness}
            label={label}
            host={host}
            command={command}
            onSignIn={guided ? onSignIn : undefined}
            disabled={busy}
            onPendingChange={onPendingChange}
          />
        </div>
      )}
    </li>
  );
}
