// PolyForm Noncommercial 1.0.0. See LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useMatch } from "react-router-dom";
import { PageLoading } from "@/components/PageLoading";
import { Button } from "@/components/ui/button";
import { ExtensionProvider } from "@/extensions/ExtensionProvider";
import { useIdentityReady } from "@/hooks/useViewerId";
import { withBasePath } from "@/lib/basePath";
import { BOOT_PROBE_TIMEOUT_MS } from "@/lib/bootCapabilities";
import { privateProfile, type MobileCompanionProfile, type ServerInfo } from "@/lib/capabilities";
import { getCurrentUserId, subscribeIdentity } from "@/lib/identity";
import { isMobileStoreRelease, openServerSetup } from "@/lib/nativeBridge";
import { CompanionContext } from "./CompanionContext";
import { ReportDialog } from "./ReportDialog";
import { deployment, namedViewer, useMobilePermission } from "./useMobilePermission";

const LoginPage = lazy(() =>
  import("@/pages/LoginPage").then((page) => ({ default: page.LoginPage })),
);

interface ChatProps {
  startChat: () => void;
  children: ReactNode;
}

export function MobileCompanionGate({
  info,
  children,
  startChat,
}: ChatProps & { info: ServerInfo | "loading" }) {
  if (!isMobileStoreRelease()) return <ExtensionProvider>{children}</ExtensionProvider>;
  if (info === "loading") return <CheckingServer />;
  if (!info.mobile_companion) {
    return <Unavailable>Could not verify this server’s mobile privacy information.</Unavailable>;
  }
  if (info.needs_setup || info.single_user) {
    return (
      <Unavailable>
        This app requires an existing account. Ask the server operator to finish account setup.
      </Unavailable>
    );
  }
  const profile = privateProfile(info);
  if (!profile) {
    return (
      <Unavailable>
        This app requires a private server with sign-in, sharing turned off and a verified mobile
        disclosure.
      </Unavailable>
    );
  }
  return (
    <CompanionAccount info={info} profile={profile} startChat={startChat}>
      {children}
    </CompanionAccount>
  );
}

function Screen({ children }: { children: ReactNode }) {
  return (
    <main
      className="flex h-dvh flex-col items-center overflow-y-auto bg-background px-4 text-ui"
      style={{ paddingTop: "var(--triune-safe-top)", paddingBottom: "var(--triune-safe-bottom)" }}
    >
      <div className="my-auto w-full max-w-sm space-y-4 py-6 [overflow-wrap:anywhere]">
        {children}
      </div>
    </main>
  );
}

function CheckingServer() {
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setDelayed(true), BOOT_PROBE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);
  return delayed ? <Unavailable>Still waiting for the server.</Unavailable> : <PageLoading />;
}

function Unavailable({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return (
    <Screen>
      <p role="alert">{children}</p>
      <div className="flex flex-wrap gap-3">
        <Button onClick={retry ?? (() => window.location.reload())}>Try again</Button>
        <Button variant="outline" onClick={openServerSetup}>
          Change server
        </Button>
      </div>
    </Screen>
  );
}

function CompanionAccount({
  info,
  profile,
  ...chat
}: ChatProps & { info: ServerInfo; profile: MobileCompanionProfile }) {
  const login = useMatch("/login");
  const register = useMatch("/register/*");
  const setup = useMatch("/setup/*");
  const viewer = useSyncExternalStore(subscribeIdentity, getCurrentUserId);
  const ready = useIdentityReady();

  // These routes must never mount the workspace, its extensions or account creation.
  if (register || setup) {
    return (
      <Screen>
        <p>Use an existing account to sign in. Account creation is unavailable in this app.</p>
        <Button asChild>
          <a href={withBasePath(info.accounts_enabled ? "/login" : "/")}>Continue</a>
        </Button>
      </Screen>
    );
  }
  if (login && info.accounts_enabled) {
    return (
      <Suspense fallback={<PageLoading />}>
        <LoginPage />
      </Suspense>
    );
  }
  if (!namedViewer(viewer, profile.demo)) {
    if (!ready) return <CheckingServer />;
    return (
      <Unavailable>Could not verify your account. Sign in to this server to continue.</Unavailable>
    );
  }
  const server = deployment();
  return (
    <Permission
      key={JSON.stringify([server, viewer, profile, info.accounts_enabled])}
      accounts={info.accounts_enabled}
      viewer={viewer}
      server={server}
      profile={profile}
      {...chat}
    />
  );
}

function StartChat({ startChat, children }: ChatProps) {
  const [started, setStarted] = useState(false);
  // The parent installs the grant in its layout effect before restoring queued work.
  useEffect(() => {
    startChat();
    setStarted(true);
  }, [startChat]);
  return started ? children : <PageLoading />;
}

function Permission({
  profile: initial,
  viewer,
  server,
  accounts,
  ...chat
}: ChatProps & {
  profile: MobileCompanionProfile;
  viewer: string;
  server: string;
  accounts: boolean;
}) {
  const { profile, permission, checking, promptKey, check, pause } = useMobilePermission(
    initial,
    viewer,
    server,
    accounts,
  );
  const [report, setReport] = useState<{ answer?: string } | null>(null);
  const [hidden, setHidden] = useState(() => new Set<string>());
  const withdraw = useCallback(() => pause("declined"), [pause]);
  useEffect(() => {
    if (permission !== "allowed") setReport(null);
  }, [permission]);
  const companion = useMemo(
    () => ({
      profile,
      withdraw,
      report: (answer?: string) => setReport({ answer }),
      hidden,
      show: (answer: string) =>
        setHidden((previous) => {
          const next = new Set(previous);
          next.delete(answer);
          return next;
        }),
    }),
    [profile, hidden, withdraw],
  );

  if (permission === "failed") {
    if (checking) return <CheckingServer />;
    return (
      <Unavailable retry={() => void check(false)}>
        Chat is paused. Could not verify the same account and private server. Sign in again if your
        account changed.
      </Unavailable>
    );
  }
  if (permission !== "allowed") {
    return (
      <Screen>
        <h1 className="text-2xl font-semibold tracking-tight">
          {profile.demo ? "Allow demo chat?" : "Allow AI chat?"}
        </h1>
        <p>
          {profile.demo ? "Demo guest" : "Signed in as "}
          {!profile.demo && <bdi>{viewer.length > 1 ? viewer[0] : ""}•••</bdi>} on{" "}
          <bdi>{window.location.host}</bdi>.
        </p>
        {profile.demo ? (
          <p>
            <bdi>{profile.operator}</bdi> runs this demo. Only enter sample text. The following
            simulator handles your messages without contacting an AI provider.
          </p>
        ) : (
          <p>
            <bdi>{profile.operator}</bdi> runs this server. To answer your requests, the server can
            send your messages, chat history, attachments, workspace files and tool results to these
            AI providers.
          </p>
        )}
        <ul className="list-disc space-y-1 pl-5">
          {Array.from(new Set(profile.recipients), (name) => (
            <li key={name}>
              <bdi>{name}</bdi>
            </li>
          ))}
        </ul>
        <a
          className="block w-fit text-primary underline"
          href={profile.privacy_url}
          target={profile.demo ? undefined : "_blank"}
          rel="noopener noreferrer"
        >
          Privacy policy
        </a>
        <p>
          Allowing chat can send pending messages from this device. Withdraw permission in Settings
          → General. Work already accepted by the server can continue.
        </p>
        {permission === "declined" && (
          <p role="status">Chat is paused on this device. Your unsent drafts stay here.</p>
        )}
        {permission === "review" && (
          <p role="status">
            Chat is paused. Review the current disclosure before allowing chat again.
          </p>
        )}
        <div className="flex flex-col gap-3">
          <Button
            key={promptKey}
            loading={checking === "approval"}
            onClick={() => void check(true)}
          >
            Allow for this launch
          </Button>
          {permission !== "declined" && (
            <Button variant="outline" onClick={withdraw}>
              Don’t allow
            </Button>
          )}
          {permission === "declined" && (
            <Button variant="outline" onClick={openServerSetup}>
              Change server
            </Button>
          )}
        </div>
      </Screen>
    );
  }
  return (
    <CompanionContext.Provider value={companion}>
      <StartChat {...chat} />
      {report && (
        <ReportDialog
          operator={profile.operator}
          demo={profile.demo}
          onClose={() => setReport(null)}
          hideAnswer={
            !profile.demo && report.answer
              ? () => setHidden((previous) => new Set(previous).add(report.answer!))
              : undefined
          }
        />
      )}
    </CompanionContext.Provider>
  );
}
