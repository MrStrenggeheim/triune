// Modified for Triune.
import { useEffect, useState } from "react";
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
  isNativeCursorHarness,
  manualSetupCommand,
  useResolvedSetupSteps,
  type ResolvedSetupStep,
} from "@/lib/harnessSetup";
import { ApiError } from "@/lib/sessionsApi";
import { HarnessCredentialForm } from "@/shell/HarnessCredentialForm";
import { HarnessLogin, SetupCommandRow } from "@/shell/HarnessLogin";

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
  const canCheck =
    isFeatureEnabled(info, "harness_install") &&
    host?.status === "online" &&
    !host.sandbox_provider;
  const steps = useResolvedSetupSteps(harness, host);
  const installable = harnessInstallableOnHost(info, harness, host, update);
  const authable = harnessAuthableOnHost(info, harness, host);
  const name = agentName ?? harness ?? "this agent";
  const installComplete = steps.every((step) => step.kind !== "install" || step.status === "done");
  const allDone = steps.length > 0 && steps.every((step) => step.status === "done");
  const login = harnessLoginOnHost(
    info,
    host,
    steps.find((step) => step.kind === "auth"),
  );
  const [activeLogin, setActiveLogin] = useState<string | null>(null);
  const loginKey = JSON.stringify([host?.host_id, harness, login]);
  const signingIn = login && activeLogin === loginKey && open;
  useEffect(() => {
    if (!open || activeLogin !== loginKey) setActiveLogin(null);
  }, [open, loginKey, activeLogin]);

  const checkAgain = () => {
    if (!canCheck || refresh.isPending || !harness) return;
    refresh.mutate(host.host_id, {
      onSuccess: (result) => {
        if (result.configured_harnesses[harness] !== true)
          showToast(`${name} still needs setup on ${host.name}.`);
        else if (steps.some((step) => step.kind === "auth" && step.status_key === null)) {
          showToast(
            `${name} is available on ${host.name}. The host can’t verify provider sign-in.`,
          );
        }
      },
      onError: (reason) => {
        if (
          reason instanceof ApiError &&
          (reason.code === "refresh_unsupported" || reason.status === 504)
        ) {
          void refetch().then(({ error }) => {
            if (error) showToast(error.message, { duration: 0 });
          });
        } else showToast(reason.message, { duration: 0 });
      },
    });
  };

  // The dialog can switch targets while installations are still pending.
  // Read every pending mutation, since one observer remembers only the latest.
  const installing = useInstallingHarnesses(host?.host_id ?? "");
  const installingThisHarness = !!harness && installing.has(harness);

  const startInstall = (h: string) => {
    // useInstallHarness updates the cache even when a later call replaces these callbacks.
    install.mutate(h, {
      onSuccess: (result) => {
        // The install succeeded, but the harness may still need a credential
        // (e.g. Codex → "needs-auth"): key the toast on the refreshed readiness
        // so it doesn't claim "ready" while a sign-in row is still showing.
        const ready =
          result.configured_harnesses[h] === true &&
          !steps.some((step) => step.kind === "auth" && step.status_key === null);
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
        if (!next) setActiveLogin(null);
        onOpenChange(next);
      }}
    >
      <DialogContent
        className={
          signingIn
            ? "max-h-[90dvh] overflow-y-auto sm:max-w-3xl"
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
        </DialogHeader>

        {!host || host.status !== "online" ? (
          <DialogDescription>
            Reconnect {hostProp?.name ?? "the selected host"} to continue setup.
          </DialogDescription>
        ) : signingIn && login ? (
          <HarnessLogin
            hostId={host.host_id}
            slug={login}
            onExit={(completed) => {
              setActiveLogin(null);
              if (completed) checkAgain();
              else
                showToast("Sign-in was interrupted. Retry or use the host command.", {
                  duration: 0,
                });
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
                update={update}
                host={host}
                onInstall={startInstall}
                onSignIn={
                  login && installComplete && !refresh.isPending
                    ? () => setActiveLogin(loginKey)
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

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => (signingIn ? setActiveLogin(null) : onOpenChange(false))}
          >
            {signingIn ? "Back" : allDone ? "Done" : "Close"}
          </Button>
          {!signingIn && !allDone && !installingThisHarness && canCheck && (
            <Button
              type="button"
              variant="outline"
              loading={refresh.isPending}
              onClick={checkAgain}
            >
              Check again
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
  host: Host | undefined | null;
  update: boolean;
  onSignIn?: () => void;
  onInstall: (harness: string) => void;
}) {
  const [formOpen, setFormOpen] = useState(false);
  const done = step.status === "done";
  const isInstall = step.kind === "install";
  const showInstall = isInstall && step.action === "install" && installable;
  const needsNode = isInstall && update && step.harness === DEEPSEEK_HARNESS_ID;
  const command = needsNode ? null : manualSetupCommand(step, isInstall && update);
  const canSignIn = step.kind === "auth" && !done && onSignIn;
  const showForm = step.kind === "auth" && !done && authable;
  const detail = done
    ? doneDetail(step.kind)
    : needsNode
      ? `Install ${DEEPSEEK_NODE_REQUIREMENT} on ${host?.name}.`
      : isInstall && update
        ? `Update the installed version on ${host?.name}.`
        : /(?:omni|omnigent|triune) setup/i.test(step.detail) ||
            (isInstall && !showInstall && step.action === "install" && !command)
          ? `Install ${label} on ${host?.name} and configure its provider credentials.`
          : step.detail;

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
            data-testid="harness-setup-install"
            onClick={() => onInstall(step.harness)}
          >
            {update ? "Update" : "Install"}
          </Button>
        )}
        {canSignIn && (
          <Button type="button" size="sm" onClick={onSignIn}>
            Sign in
          </Button>
        )}
        {showForm && (
          <Button
            type="button"
            size="sm"
            disabled={!installComplete}
            variant={formOpen || canSignIn ? "outline" : "default"}
            data-testid="harness-setup-add-credential"
            aria-expanded={formOpen}
            onClick={() => setFormOpen((v) => !v)}
          >
            {formOpen ? "Cancel" : canSignIn ? "API key or gateway" : "Set up auth"}
          </Button>
        )}
      </div>
      {!done && !showInstall && !showForm && command && (isInstall || installComplete) && (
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
      {showForm && installComplete && formOpen && (
        <div className="ml-7">
          <HarnessCredentialForm
            harness={step.harness}
            label={label}
            host={host}
            command={command}
            onDone={() => setFormOpen(false)}
          />
        </div>
      )}
    </li>
  );
}
