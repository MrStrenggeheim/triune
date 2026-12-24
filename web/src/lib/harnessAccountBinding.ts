// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
import type { Host } from "@/hooks/useHosts";
import { getBasePath } from "@/lib/basePath";
import { getOmnigentServerIdentity } from "@/lib/host";
import { authenticatedFetch } from "@/lib/identity";
import { ApiError, apiErrorFromResponse, sessionMetadataAuthority } from "@/lib/sessionsApi";
import { readResourceViewState, writeResourceViewState } from "@/lib/resourceViewStorage";

// A configured provider can make the harness ready without a Claude CLI login.
export async function checkClaudeMachineLogin(
  hostId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const response = await authenticatedFetch(
    `/v1/hosts/${encodeURIComponent(hostId)}/harnesses/claude-native/accounts/default/check`,
    { method: "POST", signal },
  );
  if (!response.ok) throw await apiErrorFromResponse(response);
  const result = await response.json();
  if (typeof result?.signed_in !== "boolean") {
    throw new Error("Machine did not confirm Claude sign-in.");
  }
  return result.signed_in;
}

export function hostSupportsHarnessAccounts(
  host: Host | null | undefined,
  viewerId: string | null,
) {
  return (
    viewerId !== null &&
    host?.owner === viewerId &&
    host.harness_accounts === true &&
    !host.sandbox_provider
  );
}

export function isHarnessAccountId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

export function harnessAccountSwitchError(error: Error, machineName: string) {
  if (error instanceof ApiError && error.status === 404) {
    return "This account is unavailable. Refresh accounts and choose another.";
  }
  if (error instanceof ApiError && !/^\d{3}(?:\s|$)/.test(error.message)) {
    if (/sign in to the default harness/i.test(error.message)) {
      return `Sign in to ${machineName} in Settings → Harnesses before switching.`;
    }
    if (/sign in to the selected harness account/i.test(error.message)) {
      return "Sign in to the selected account in Settings → Harnesses before switching.";
    }
    return error.message;
  }
  return "Couldn’t confirm the account change. Check the machine connection and try again.";
}

const STORAGE_PREFIX = "omnigent:harness-account:";

export function harnessAccountStorageKey(kind: string, ...scope: string[]) {
  return STORAGE_PREFIX + JSON.stringify([kind, ...scope]);
}

export function subscribeHarnessAccountStorage(key: string, notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) notify();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

export function preferredHarnessAccountKey(
  viewerId: string | null,
  hostId: string | null | undefined,
  harness: string | null | undefined,
) {
  const server = getOmnigentServerIdentity();
  return server && viewerId && hostId && harness
    ? harnessAccountStorageKey("preferred", server, getBasePath(), viewerId, hostId, harness)
    : null;
}

export function readPreferredHarnessAccount(key: string | null): string | null {
  try {
    const stored = key ? localStorage.getItem(key) : null;
    return isHarnessAccountId(stored) ? stored : null;
  } catch {
    return null;
  }
}

async function confirmedAccount(response: Response) {
  if (!response.ok) throw await apiErrorFromResponse(response);
  const { harness_account_id: id } = (await response.json()) as { harness_account_id?: unknown };
  if (id !== null && !isHarnessAccountId(id)) throw new Error("Invalid harness account response.");
  const serverTime = Date.parse(response.headers.get("Date") ?? "");
  return { id, confirmedAt: (Number.isFinite(serverTime) ? serverTime : Date.now()) / 1000 };
}

export async function fetchSessionHarnessAccount(sessionId: string, signal?: AbortSignal) {
  const response = await authenticatedFetch(
    `/v1/sessions/${encodeURIComponent(sessionId)}/harness-account`,
    { signal, cache: "no-store" },
  );
  return confirmedAccount(response);
}

export async function updateSessionHarnessAccount(sessionId: string, accountId: string | null) {
  const response = await authenticatedFetch(
    `/v1/sessions/${encodeURIComponent(sessionId)}/harness-account`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harness_account_id: accountId }),
    },
  );
  return confirmedAccount(response);
}

export function harnessAccountUsageBoundaryKey(authority: string, sessionId: string) {
  return ["harness-account-usage-boundary", authority, sessionId] as const;
}

interface HarnessAccountObservation {
  id: string | null;
  usageAfter: number | null;
}

export function harnessAccountObservationKey(authority: string, sessionId: string) {
  return harnessAccountStorageKey("observation", authority, sessionId);
}

export function readHarnessAccountObservation(sessionId: string) {
  try {
    const stored = localStorage.getItem(
      harnessAccountObservationKey(sessionMetadataAuthority(), sessionId),
    );
    if (stored) {
      const observation = JSON.parse(stored) as HarnessAccountObservation;
      if (
        observation &&
        (observation.id === null || isHarnessAccountId(observation.id)) &&
        (observation.usageAfter === null || Number.isFinite(observation.usageAfter))
      ) {
        return observation;
      }
    }
  } catch {
    // Keep using this tab's view state when browser storage is unavailable.
  }
  return readResourceViewState<HarnessAccountObservation>(`harness-account:${sessionId}`);
}

export function writeHarnessAccountObservation(
  sessionId: string,
  observation: HarnessAccountObservation,
) {
  try {
    localStorage.setItem(
      harnessAccountObservationKey(sessionMetadataAuthority(), sessionId),
      JSON.stringify(observation),
    );
  } catch {
    writeResourceViewState(`harness-account:${sessionId}`, observation);
  }
}
