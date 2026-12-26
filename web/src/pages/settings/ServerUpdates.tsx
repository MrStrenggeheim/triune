import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { onlineManager, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useIsAdmin } from "@/hooks/useIsAdmin";
import { useIdentityReady, useViewerId } from "@/hooks/useViewerId";
import { getBasePath } from "@/lib/basePath";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { getOmnigentServerIdentity } from "@/lib/host";
import { ApiError } from "@/lib/sessionsApi";
import {
  fetchReleaseNotice,
  fetchServerUpdate,
  type ServerUpdate,
  type UpdateRequest,
} from "@/lib/serverUpdateApi";
import { SettingsGroup } from "@/components/SettingsGroup";
import { SettingsLabel } from "@/components/SettingsLabel";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { ServerUpdateDialog } from "./ServerUpdateDialog";

const messages: Record<ServerUpdate["status"], string> = {
  unknown: "Update availability is unknown.",
  checking: "Checking for releases…",
  up_to_date: "The server is up to date.",
  offline: "Could not reach the release service.",
  available: "A server update is available.",
  unsupported: "Server updates are unavailable on this deployment.",
  installing: "Installing the update. Waiting for the server to reconnect…",
  failed: "The update failed.",
};

interface UpdateControls {
  data?: ServerUpdate;
  status: ServerUpdate["status"];
  installed?: string | null;
  available: string | null;
  refreshing: boolean;
  busy: boolean;
  disconnected: boolean;
  error: string | null;
  review?: () => void;
  submit: (request: UpdateRequest) => void;
  refresh: () => void;
}

const UpdateContext = createContext<UpdateControls | null>(null);
function eligibleRelease(data: ServerUpdate | undefined) {
  return data?.can_install && (data.status === "available" || data.status === "failed")
    ? data.release
    : null;
}
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const isOnline = () => onlineManager.isOnline();

function wasDismissed(key: string) {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    // The provider also remembers Later in memory when storage is blocked.
    return false;
  }
}

function releaseVersion(release: string | null) {
  return release?.replace(/-[0-9a-f]{12}$/, "");
}

function accessDenied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

export function ServerUpdatesProvider({ children }: { children: ReactNode }) {
  const info = useServerInfo();
  const admin = useIsAdmin();
  const viewer = useViewerId();
  const identityReady = useIdentityReady();
  const server = getOmnigentServerIdentity();
  const basePath = getBasePath();
  const local = info !== "loading" && info.single_user;
  const noticeViewer = local ? "local" : viewer;
  const noticesEnabled = !!(
    server &&
    info !== "loading" &&
    info.capabilities?.release_notice &&
    (noticeViewer || (identityReady && !info.login_url && !info.accounts_enabled))
  );
  const noticeKey = useMemo(
    () => ["release-notice", server, basePath, noticeViewer],
    [server, basePath, noticeViewer],
  );
  const notices = useQuery({
    queryKey: noticeKey,
    enabled: noticesEnabled,
    queryFn: ({ signal }) => fetchReleaseNotice(signal),
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchInterval: 6 * 60 * 60 * 1000,
    refetchIntervalInBackground: true,
  });
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const enabled = !!(
    admin &&
    viewer &&
    server &&
    info !== "loading" &&
    !local &&
    (info.accounts_enabled || info.login_url) &&
    info.capabilities?.server_update
  );
  const queryKey = useMemo(
    () => ["server-update", server, viewer, basePath],
    [server, viewer, basePath],
  );
  const client = useQueryClient();
  const query = useQuery({
    queryKey,
    enabled,
    queryFn: ({ signal }) => fetchServerUpdate(undefined, signal),
    retry: false,
    refetchInterval: ({ state }) =>
      !accessDenied(state.error) &&
      (state.data?.status === "checking" || state.data?.status === "installing")
        ? 2500
        : false,
  });
  const mutation = useMutation({
    onMutate: ({ key }) => client.cancelQueries({ queryKey: key, exact: true }),
    mutationFn: async ({ request }: { request: UpdateRequest; key: typeof queryKey }) =>
      fetchServerUpdate(request),
    onSuccess: (data, { key, request }) => {
      client.setQueryData(key, data);
      if (request.action === "install") setReviewing(null);
    },
    onError: (_error, { key }) => {
      void client.invalidateQueries({ queryKey: key, exact: true });
    },
    retry: false,
    networkMode: "always",
  });
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const denied = accessDenied(query.error);
  const data = enabled && !denied && query.data?.status !== "unsupported" ? query.data : undefined;
  const notice = noticesEnabled && !notices.isError ? notices.data : undefined;
  const candidate = eligibleRelease(data);
  const published =
    notice?.status === "available" && data?.status !== "installing" ? notice.version : null;
  // The six-hour check can discover a newer release than the last managed check.
  const managedVersion = releaseVersion(candidate);
  const release =
    published &&
    managedVersion &&
    published.localeCompare(managedVersion, "en", { numeric: true }) > 0
      ? null
      : candidate;
  const available = release ?? published;
  const installed = data?.current_release ?? notice?.current_version;
  const status =
    published && !release
      ? "available"
      : (data?.status ?? notice?.status ?? (notices.isFetching ? "checking" : "offline"));
  // A managed rebuild at the installed version is identified by its full build ID.
  const releaseId =
    release && managedVersion === releaseVersion(data?.current_release ?? null)
      ? release
      : release
        ? managedVersion
        : published;
  const releaseKey = `triune:release-later:${JSON.stringify([server, basePath, noticeViewer, releaseId])}`;
  const currentMutation =
    mutation.variables?.key[1] === server &&
    mutation.variables?.key[2] === viewer &&
    mutation.variables?.key[3] === basePath;
  const busy = currentMutation && mutation.isPending;
  const disconnected = !online || (!!data && (query.isError || query.isPaused));
  const error = currentMutation && mutation.error ? mutation.error.message : null;
  const { mutate, reset } = mutation;
  const { refetch } = query;
  const { refetch: refetchNotice, isFetching: refreshing } = notices;
  const submit = useCallback(
    (request: UpdateRequest) => {
      if (data && !busy && !disconnected) mutate({ request, key: queryKey });
    },
    [data, busy, disconnected, mutate, queryKey],
  );
  const value = useMemo<UpdateControls | null>(
    () =>
      data || noticesEnabled
        ? {
            data,
            installed,
            available,
            status,
            refreshing: refreshing || (!noticesEnabled && data?.status === "checking"),
            busy,
            disconnected,
            error,
            submit,
            refresh: () => {
              if (noticesEnabled && disconnected) void refetchNotice();
              else if (noticesEnabled) {
                void client.prefetchQuery({
                  queryKey: noticeKey,
                  queryFn: ({ signal }) => fetchReleaseNotice(signal, true),
                  staleTime: 0,
                  retry: false,
                });
              }
              if (data && disconnected) void refetch();
              else if (data && data.status !== "checking" && data.status !== "installing")
                submit({ action: "check" });
            },
            review: releaseId
              ? () => {
                  reset();
                  setReviewing(releaseKey);
                }
              : undefined,
          }
        : null,
    [
      data,
      installed,
      available,
      status,
      refreshing,
      noticesEnabled,
      refetchNotice,
      client,
      noticeKey,
      busy,
      disconnected,
      error,
      submit,
      refetch,
      reset,
      releaseId,
      releaseKey,
    ],
  );
  const showDialog =
    !!releaseId &&
    !disconnected &&
    (reviewing === releaseKey ||
      (dismissed !== releaseKey &&
        !wasDismissed(releaseKey) &&
        (!release || data?.status === "available")));
  function later() {
    setDismissed(releaseKey);
    setReviewing(null);
    try {
      localStorage.setItem(releaseKey, "1");
    } catch {
      // Keep the in-memory dismissal even if the browser blocks storage.
    }
  }
  return (
    <UpdateContext.Provider value={value}>
      {children}
      {showDialog && data && release ? (
        <ServerUpdateDialog
          installed={data.current_release}
          available={release}
          notes={data.release_notes ?? null}
          busy={busy}
          error={error ?? (data.status === "failed" ? data.detail || messages.failed : null)}
          onLater={later}
          onInstall={() => {
            submit({ action: "install", release });
          }}
        />
      ) : showDialog && published && notice ? (
        <ServerUpdateDialog
          installed={notice.current_version}
          available={published}
          notes={notice.notes}
          busy={false}
          error={null}
          onLater={later}
          guidance={
            data
              ? "Installation is not ready. Check for updates in Settings → General when work finishes."
              : "Update Triune manually using your original installation method, or ask your server administrator."
          }
        />
      ) : null}
    </UpdateContext.Provider>
  );
}

export function ServerUpdateSettings() {
  const controls = useContext(UpdateContext);
  if (!controls) return null;
  const { data, busy, disconnected, error, submit, installed, available, status } = controls;
  const installing = data?.status === "installing";
  return (
    <SettingsGroup title="Server updates" contentClassName="flex flex-col gap-4">
      <div aria-live="polite" className="text-ui">
        <p>{disconnected ? "Disconnected from the server." : messages[status]}</p>
        {!disconnected && data?.detail && (
          <p className="break-words text-muted-foreground">{data.detail}</p>
        )}
        {installed && <p className="break-all text-muted-foreground">Installed: {installed}</p>}
        {available && <p className="break-all text-muted-foreground">Available: {available}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {controls.review && (
          <Button disabled={busy || disconnected} onClick={controls.review}>
            {status === "failed" ? "Review and retry" : "Review update"}
          </Button>
        )}
        <Button
          variant="outline"
          disabled={busy || (!disconnected && (controls.refreshing || installing))}
          onClick={controls.refresh}
        >
          {disconnected ? "Reconnect" : "Check for updates"}
        </Button>
      </div>
      {data?.automatic_idle_supported === true && (
        <div className="flex items-center justify-between gap-4 border-t border-border pt-4">
          <SettingsLabel
            label="Install automatically when idle"
            description="Wait for active runs to finish before installing and restarting the server."
          />
          <Switch
            aria-label="Install automatically when idle"
            checked={data.mode === "automatic_idle"}
            disabled={busy || disconnected || installing}
            onCheckedChange={(checked) =>
              submit({ action: "mode", mode: checked ? "automatic_idle" : "manual" })
            }
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-ui text-destructive">
          {error}
        </p>
      )}
    </SettingsGroup>
  );
}
