// Modified for Triune.
import { TooltipButton } from "@/components/ui/tooltip";
/**
 * The Electron server-selector-v2 flow: landing → deployment mode → server
 * select, inside one card that resizes between steps. Mounted only by
 * `server-selector-v2.tsx` (the Electron setup page), wired to the native
 * `triuneSetup` bridge via the `setup` prop.
 */

import { type CSSProperties, useRef, useState } from "react";
import { Settings } from "lucide-react";
import { AnimatedTriunePanel } from "@/components/onboarding/AnimatedTriunePanel";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { LandingFooter } from "@/pages/onboarding/LandingFooter";
import { LandingStep } from "@/pages/onboarding/LandingStep";
import { HarnessIconRow, LocalIntroStep } from "@/pages/onboarding/LocalIntroStep";
import { type Runner, RunnerStep } from "@/pages/onboarding/RunnerStep";
import {
  isLocalInstall,
  ServerHeroIcons,
  ServerSelectStep,
} from "@/pages/onboarding/ServerSelectStep";
import { SetupTerminalStep } from "@/pages/onboarding/SetupTerminalStep";
import { INVALID_SERVER_URL, isServerTarget } from "./serverTargets";
import { CliInstallStep } from "@/pages/onboarding/CliInstallStep";

/**
 * Outcome of a connect attempt. `error` → the connect was rejected and the
 * message should be shown. Cancellation leaves the current page open.
 */
export interface ConnectResult {
  error?: string;
  cancelled?: boolean;
}

/** What an in-flight connect is waiting on: browser sign-in, or the server page. */
export type ConnectPhase = "connecting" | "authenticating";

/** An in-flight connect as the steps show it: its phase (or a pending Cancel),
 *  and why a Cancel didn't take. */
export interface ConnectProgress {
  phase: ConnectPhase | "cancelling";
  error?: string;
}

/** Actions + data the Electron shell supplies to the flow. */
export interface ServerSelectorV2Setup {
  /** Initial server URL to prefill (saved / failed / default). */
  initialUrl: string;
  /** Step to open on. "server" jumps straight to the server list ("Connect to
   *  new server…" from a connected window); default is the first-run landing. */
  initialStep?: "server";
  /** Optional error banner (from the shell's ?error=&url= params). */
  error?: string;
  /** Recently-connected server URLs (most recent first). */
  recentServers: string[];
  /** Organization-provided server URLs. */
  managedServers: string[];
  /** Display names for managed servers, server URL → name (from the MDM URL). */
  managedServerNames?: Record<string, string>;
  /** Names servers gave themselves, origin → name. Display only. */
  serverNames?: Record<string, string>;
  /** Whether the `triune` CLI is already installed. Drives the "Install" vs
   *  "Start"/"Open" action label and whether install runs first. */
  installed?: boolean;
  /** Whether the shell can install the CLI automatically. */
  installSupported?: boolean;
  localLaunchSupported?: boolean;
  /** Refresh CLI status after a manual install; true when detected. */
  onRecheckCli?: () => Promise<boolean>;
  /** Has connected to any server before (returning user). The shell counts MDM
   *  presets too, which `recentServers` excludes, so it outlives the list. */
  connectedBefore?: boolean;
  /** start-local would reuse a healthy server (checked at load) → the local
   *  intro and its terminal read "Open"/"Opening" rather than "Start". */
  localServerRunning?: boolean;
  /** Verified loopback address, including a custom port when one is in use. */
  localServerUrl?: string | null;
  /** Persist + navigate to a server URL. Resolves `{error}` when the connect
   *  was rejected — so the step can show it rather than silently doing nothing.
   *  Navigation on success replaces this page. `onPhase` reports progress. */
  onConnect: (url: string, onPhase?: (phase: ConnectPhase) => void) => Promise<ConnectResult>;
  /** Cancel the in-flight onConnect. Resolves whether the shell cancelled it
   *  (onConnect then resolves `{cancelled}`); false → it's already finishing. */
  onCancelConnect?: () => Promise<boolean>;
  /** Start (or reuse) the local server, then connect to it. Resolves the
   *  outcome so the terminal step can show ready/failed (on success the window
   *  navigates away, so it resolves only on failure in practice). */
  onStartLocal: () => Promise<{ ok: boolean; error?: string }>;
  /** Subscribe to the local server's startup log lines while it boots; returns
   *  an unsubscribe. Absent on older shells / browser preview → the terminal
   *  step shows the coarse phases only. */
  onSetupLog?: (cb: (line: string) => void) => () => void;
  /** Install the triune CLI (macOS). Present only when the CLI is missing and
   *  the shell supports it; absent → the install step is skipped. */
  onInstallCli?: () => Promise<{ ok: boolean; error?: string }>;
  /** Subscribe to the CLI installer's output lines; returns an unsubscribe. */
  onInstallLog?: (cb: (line: string) => void) => () => void;
  /** Connect the picked runner to `url` before opening it. Absent → the runner
   *  step just opens the server. */
  onConnectRunner?: (url: string, runner: Runner) => Promise<{ ok: boolean; error?: string }>;
  /** Subscribe to onConnectRunner's output lines; returns an unsubscribe. */
  onRunnerLog?: (cb: (line: string) => void) => () => void;
  /** Remove a recent server from the saved list, if the shell supports it. */
  onRemoveServer?: (url: string) => void;
  /** Copy text to the clipboard via the shell's native bridge. */
  onCopy: (text: string) => void;
  /** Advisory reachability probe for a just-added server URL. */
  onCheckServer: (url: string) => Promise<ServerCheckResult>;
  /** Revert to the classic (legacy) setup page. */
  onSwitchToLegacy: () => void;
  /** Disable "Switch to legacy" — the env var pins the selector on, so it can't
   *  take effect. */
  switchToLegacyDisabled?: boolean;
  /** Set the wizard's live color scheme (System/Light/Dark), if the shell
   *  supports it. Absent → the theme submenu is hidden. */
  onSetColorScheme?: (scheme: "light" | "dark" | "system") => void;
  /** The shell's current color-scheme source, to seed the radio (themeSource
   *  survives navigation, so it may be non-system on return to setup). */
  initialColorScheme?: "system" | "light" | "dark";
}

/** Result of the advisory reachability probe. */
export interface ServerCheckResult {
  status: "ok" | "reachable" | "unreachable";
}

type Step = "landing" | "local" | "runner" | "server" | "terminal";

// Per-step card dimensions (px). The panel shrinks as steps gain content; the
// card grows for the scrollable server list. Drives the CSS-transition resize.
const CARD: Record<Step, { height: number; panelHeight: number }> = {
  landing: { height: 560, panelHeight: 308 },
  local: { height: 560, panelHeight: 150 },
  runner: { height: 560, panelHeight: 150 },
  server: { height: 600, panelHeight: 64 },
  terminal: { height: 560, panelHeight: 240 },
};

export function ServerSelectorV2({ setup }: { setup: ServerSelectorV2Setup }) {
  const mobile = useIsMobileViewport();
  // Presets appear on the landing unless the shell requests recovery or a new connection.
  const managedServers = setup.managedServers.filter((url) => isServerTarget(url, true));
  const recentServers = setup.recentServers.filter(
    (url) => isServerTarget(url) && !managedServers.includes(url),
  );
  const invalidList =
    managedServers.length !== setup.managedServers.length ||
    setup.recentServers.some((url) => !isServerTarget(url));
  const invalidInitial =
    (!!setup.initialUrl && !isServerTarget(setup.initialUrl)) ||
    (!!setup.localServerUrl && !isServerTarget(setup.localServerUrl));
  const setupError = invalidInitial || invalidList ? INVALID_SERVER_URL : setup.error;
  const mdm = managedServers.length > 0;
  const localServerUrl = invalidInitial ? null : setup.localServerUrl;
  // A failed connect reloads with an error (?error=&url=) whose banner lives on
  // the server step, so open there; "Connect to new server…" too (initialStep).
  const failedOrForced = setupError !== undefined || setup.initialStep === "server";
  // Returning users land on the server list when it has something to pick; new
  // users — or one who cleared every server — land on the welcome.
  const returning = setup.connectedBefore === true || recentServers.length > 0;
  const hasServers = recentServers.length > 0 || mdm;
  const [step, setStep] = useState<Step>(
    failedOrForced || (!mdm && returning && hasServers) ? "server" : "landing",
  );
  const [landingError, setLandingError] = useState<string>();
  // Wizard color scheme radio. Seeded from the shell's current source (which
  // survives navigation), defaulting to "system" when the shell doesn't report.
  const [colorScheme, setColorScheme] = useState<"system" | "light" | "dark">(
    setup.initialColorScheme ?? "system",
  );
  const [runnerTarget, setRunnerTarget] = useState<string | null>(null);
  const [runnerError, setRunnerError] = useState<string>();
  const pickRunnerFor = (url: string) => {
    setRunnerTarget(url);
    setRunnerError(undefined);
    setStep("runner");
  };
  // What the terminal step runs after any install (Back → `back`): start the
  // local server (a picked local install's `url` opens as-is when up), or
  // connect to a URL, first connecting the picked runner when set.
  const [terminalTarget, setTerminalTarget] = useState<
    | { kind: "local"; back: Step; url?: string }
    | { kind: "connect"; back: Step; url: string; runner?: Runner; skipInstall?: boolean }
  >({ kind: "local", back: "local" });
  // Install runs in the terminal step only when the CLI is missing AND in-app
  // install is actually offered (macOS — onInstallCli is present). An installed
  // CLI skips installation; unsupported platforms show manual instructions
  // for local setup.
  const needsInstall =
    setup.installed === false && setup.installSupported !== false && setup.onInstallCli != null;

  // The shell's progress on an in-flight onConnect (null when idle), shown by
  // whichever step started it so a long browser sign-in never looks frozen.
  const [connection, setConnection] = useState<ConnectProgress | null>(null);
  // One connect at a time: a second would supersede the first in the shell.
  const connecting = useRef(false);
  // The shell's latest phase, restored when a Cancel doesn't take.
  const shellPhase = useRef<ConnectPhase>("connecting");
  const confirmedHttpUrl = useRef<string | undefined>(undefined);
  const confirmServer = (url: string) => {
    if (confirmedHttpUrl.current === url) return true;
    confirmedHttpUrl.current = undefined;
    if (!globalThis.triuneUrl.isPlainHttpRemote(url)) return true;
    if (
      !window.confirm(
        `The connection to ${url} uses unencrypted HTTP. ` +
          "Anyone on the network path can act as this server. Continue?",
      )
    )
      return false;
    confirmedHttpUrl.current = url;
    return true;
  };
  const connectToServer = async (url: string): Promise<ConnectResult> => {
    if (!isServerTarget(url)) return { error: INVALID_SERVER_URL };
    if (connecting.current) return { cancelled: true };
    if (!confirmServer(url)) return { cancelled: true };
    connecting.current = true;
    shellPhase.current = "connecting";
    setConnection({ phase: "connecting" });
    try {
      return await setup.onConnect(url, (phase) => {
        shellPhase.current = phase;
        setConnection((c) => (c && c.phase !== "cancelling" ? { ...c, phase } : c));
      });
    } finally {
      connecting.current = false;
      setConnection(null);
    }
  };
  // Cancel shows "Cancelling…" until the shell confirms; a refusal (the connect
  // is already finishing) or failure restores the phase with the reason.
  const cancelConnect = setup.onCancelConnect
    ? async () => {
        setConnection((c) => c && { phase: "cancelling" });
        let error = "The connection is still finishing. Please try again.";
        try {
          if (await setup.onCancelConnect?.()) return;
        } catch (e) {
          error = e instanceof Error ? e.message : "Could not cancel the connection.";
        }
        setConnection((c) => c && { phase: shellPhase.current, error });
      }
    : undefined;

  const connect = async (url: string, back: Step = "server"): Promise<ConnectResult> => {
    if (!isServerTarget(url)) return { error: INVALID_SERVER_URL };
    if (!isLocalInstall(url)) return connectToServer(url);
    // Opening an existing server never requires local installation.
    if (!setup.installed) {
      if (connecting.current) return { cancelled: true };
      connecting.current = true;
      setConnection({ phase: "connecting" });
      let reachable;
      try {
        reachable = (await setup.onCheckServer(url)).status !== "unreachable";
      } catch {
        return { error: "Could not check the local server. Please try again." };
      } finally {
        connecting.current = false;
        setConnection(null);
      }
      if (reachable) return connectToServer(url);
    }
    setTerminalTarget({ kind: "local", back, url });
    setStep("terminal");
    return {};
  };
  const joinFromLanding = async (url: string) => {
    if (!isServerTarget(url)) {
      setLandingError(INVALID_SERVER_URL);
      return;
    }
    if (
      !returning &&
      setup.onConnectRunner &&
      setup.localLaunchSupported !== false &&
      !isLocalInstall(url)
    )
      return pickRunnerFor(url);
    setLandingError(undefined);
    const result = await connect(url, "landing");
    if (result.error) setLandingError(result.error);
  };
  // Connect from the terminal: success navigates away, a rejection or cancel
  // shows there (with Retry/Back) instead of a "ready" that never opens.
  const connectInTerminal = async (url: string) => {
    const result = await connectToServer(url);
    if (result.cancelled) return { ok: false, error: "Connection cancelled." };
    return { ok: result.error === undefined, error: result.error };
  };
  // Checked at run time (Retry re-checks): a picked local install that's up opens
  // that exact URL; one that's down starts like "Get started locally".
  const runTerminal = async () => {
    const t = terminalTarget;
    if (t.url !== undefined && !isServerTarget(t.url))
      return { ok: false, error: INVALID_SERVER_URL };
    if (t.kind === "connect" && t.runner && setup.onConnectRunner) {
      if (!confirmServer(t.url)) return { ok: false, error: "Connection cancelled." };
      const res = await setup.onConnectRunner(t.url, t.runner);
      if (!res.ok) return res;
    }
    if (t.kind === "connect") return connectInTerminal(t.url);
    if (t.url !== undefined && (await setup.onCheckServer(t.url)).status !== "unreachable")
      return connectInTerminal(t.url);
    return setup.onStartLocal();
  };
  const terminalRunner = terminalTarget.kind === "connect" ? terminalTarget.runner : undefined;
  const skipInstall = terminalTarget.kind === "connect" && terminalTarget.skipInstall === true;
  const manualInstall = !skipInstall && !setup.installed && !needsInstall;
  const terminalUrl = terminalTarget.url;
  const connectAnyway =
    terminalUrl !== undefined && (terminalTarget.kind === "local" || manualInstall)
      ? () =>
          setTerminalTarget({
            kind: "connect",
            back: terminalTarget.back,
            url: terminalUrl,
            skipInstall: true,
          })
      : undefined;
  const terminalCopy = terminalRunningCopy(
    terminalRunner,
    terminalTarget.kind,
    setup.localServerRunning === true,
  );
  // Whether the server step is showing its URL-input ("add") view vs the list —
  // reported up so the band can show the hero icons only in the add view.
  const [serverAddMode, setServerAddMode] = useState(false);
  const { height, panelHeight: basePanelHeight } = CARD[step];
  // The server step's add (URL-input) view shows the hero band, which needs the
  // taller panel; the list view keeps the contracted band.
  const panelHeight =
    (step === "server" && serverAddMode) || (step === "terminal" && manualInstall)
      ? 150
      : basePanelHeight;

  // Panel band: harness icons on the local intro; server hero icons on the
  // runner step and on the server step's add (URL-input) view.
  const bandContent =
    step === "local" || (step === "terminal" && manualInstall) ? (
      <HarnessIconRow />
    ) : step === "runner" || (step === "server" && serverAddMode) ? (
      <ServerHeroIcons />
    ) : undefined;

  return (
    <div
      // Preserve the card's center above the footer. Below the desktop window's
      // minimum height, let the page scroll instead of clipping the step.
      className="grid min-h-screen grid-cols-1 grid-rows-[1fr_auto] place-items-center gap-4 px-6 pt-6 pb-4 [@media(max-height:599px)]:[&>.triune-card]:max-h-none!"
      style={{ background: "var(--onboarding-wizard-background)" }}
    >
      {/* Top-right cog: settings for this setup surface. no-drag so it's
          clickable over the window's drag strip. */}
      <div
        className="fixed right-3 top-2 z-10"
        style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <TooltipButton
              type="button"
              className="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label="Server selector settings"
            >
              <Settings className="size-4" aria-hidden />
            </TooltipButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={setup.onSwitchToLegacy}
              disabled={setup.switchToLegacyDisabled}
            >
              Switch to legacy selector experience
            </DropdownMenuItem>
            {setup.onSetColorScheme && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Appearance</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={colorScheme}
                  onValueChange={(v) => {
                    const scheme = v as "system" | "light" | "dark";
                    setColorScheme(scheme);
                    setup.onSetColorScheme?.(scheme);
                  }}
                >
                  <DropdownMenuRadioItem value="system">System (default)</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="light">Light</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="dark">Dark</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <AnimatedTriunePanel
        height={height}
        autoHeight={step === "runner" && mobile}
        panelHeight={panelHeight}
        bandContent={bandContent}
        contracted={step === "server" && !serverAddMode}
      >
        {/* Keep a typed server selected when Back returns from laptop setup. */}
        {step === "landing" && (
          <LandingStep
            initialUrl={
              runnerTarget ??
              (managedServers.includes(setup.initialUrl) || recentServers.includes(setup.initialUrl)
                ? setup.initialUrl
                : undefined)
            }
            managedServers={managedServers}
            managedServerNames={setup.managedServerNames}
            serverNames={setup.serverNames}
            recentServers={recentServers}
            error={landingError}
            connection={connection}
            onCancelConnect={cancelConnect}
            onGetStarted={() => setStep("local")}
            onJoinServer={() => setStep("server")}
            onJoinManaged={joinFromLanding}
            onJoinUrl={joinFromLanding}
          />
        )}
        {step === "local" && (
          <LocalIntroStep
            installed={setup.installed || !!localServerUrl}
            startsLocal={!setup.localServerRunning}
            onBack={() => setStep("landing")}
            onInstall={() => {
              setTerminalTarget(
                localServerUrl
                  ? { kind: "connect", back: "local", url: localServerUrl, skipInstall: true }
                  : { kind: "local", back: "local" },
              );
              setStep("terminal");
            }}
          />
        )}
        {step === "runner" && runnerTarget !== null && (
          <RunnerStep
            key={runnerTarget}
            runnerTarget={runnerTarget}
            installed={setup.installed}
            error={runnerError}
            connection={connection}
            onCancelConnect={cancelConnect}
            onBack={() => setStep("landing")}
            onInstall={async (runner) => {
              if (!runner) {
                setRunnerError(undefined);
                const result = await connectToServer(runnerTarget);
                if (result.error) setRunnerError(result.error);
                return;
              }
              setTerminalTarget({
                kind: "connect",
                back: "runner",
                url: runnerTarget,
                runner,
              });
              setStep("terminal");
            }}
          />
        )}
        {step === "terminal" &&
          (manualInstall ? (
            <CliInstallStep
              onBack={() => setStep(terminalTarget.back)}
              localLaunchSupported={setup.localLaunchSupported}
              onRecheck={setup.onRecheckCli}
              onConnectAnyway={connectAnyway}
            />
          ) : (
            <SetupTerminalStep
              // Switching to server-only connect starts a fresh terminal run.
              key={terminalRunner ?? terminalTarget.kind}
              onInstallCli={needsInstall && !skipInstall ? setup.onInstallCli : undefined}
              onInstallLog={setup.onInstallLog}
              onRun={runTerminal}
              onSetupLog={terminalRunner ? setup.onRunnerLog : setup.onSetupLog}
              onBack={() => setStep(terminalTarget.back)}
              onConnectAnyway={connectAnyway}
              runningLabel={terminalCopy.label}
              runningHint={terminalCopy.hint}
              connection={connection}
              onCancelConnect={cancelConnect}
            />
          ))}
        {step === "server" && (
          <ServerSelectStep
            initialUrl={setupError === INVALID_SERVER_URL ? "" : setup.initialUrl}
            error={setupError}
            confirmServer={confirmServer}
            recentServers={recentServers}
            managedServers={managedServers}
            managedServerNames={setup.managedServerNames}
            serverNames={setup.serverNames}
            installed={setup.installed}
            onBack={() => setStep("landing")}
            onConnect={connect}
            connection={connection}
            onCancelConnect={cancelConnect}
            onRemove={setup.onRemoveServer}
            onCopy={setup.onCopy}
            onCheckServer={setup.onCheckServer}
            onAddModeChange={setServerAddMode}
          />
        )}
      </AnimatedTriunePanel>

      <LandingFooter />
    </div>
  );
}

/** Terminal heading + empty-log hint for what the run phase is doing. */
function terminalRunningCopy(
  runner: Runner | undefined,
  kind: "local" | "connect",
  localServerRunning: boolean,
): { label: string; hint: string } {
  if (runner === "local") {
    return { label: "Connecting this laptop", hint: "Connecting this laptop to the server…" };
  }
  if (kind === "connect") return { label: "Connecting", hint: "Connecting to the server…" };
  return localServerRunning
    ? { label: "Opening Triune", hint: "Connecting to the local server…" }
    : { label: "Starting Triune", hint: "Starting the local server…" };
}
