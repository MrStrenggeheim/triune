// Modified for Triune.
import { getCachedServerInfo } from "./capabilities";
import { getBasePath } from "./basePath";
import { getOmnigentServerIdentity } from "./host";
import { getCurrentUserId } from "./identity";
import { sessionMetadataAuthority } from "./sessionsApi";

const LAST_AGENT_STORAGE_KEY = "omnigent:last-agent-id";
export const DEFAULT_AGENT_STORAGE_KEY = "omnigent:default-agent-id";

/** Use the same server, deployment path and viewer as session metadata. */
export function agentPreferenceStorageKey(
  key: typeof LAST_AGENT_STORAGE_KEY | typeof DEFAULT_AGENT_STORAGE_KEY,
  resolvedViewer?: string,
): string | null {
  const current = getCurrentUserId();
  const viewer = current ?? resolvedViewer;
  const server = getOmnigentServerIdentity();
  if (!viewer || !server || (resolvedViewer && viewer !== resolvedViewer)) return null;
  // The boot probe can resolve before the synchronous identity getter catches up.
  const scope = current
    ? sessionMetadataAuthority()
    : JSON.stringify([server, getBasePath(), viewer]);
  const suffix = `:v1:${scope}`;
  if (viewer === "local") {
    const info = getCachedServerInfo();
    if (!info?.single_user || info.accounts_enabled || info.login_url) return null;
    // Both unbound keys belong together. A second server must not inherit the
    // last-used choice just because the first server read the default first.
    for (const legacy of [DEFAULT_AGENT_STORAGE_KEY, LAST_AGENT_STORAGE_KEY]) {
      const value = localStorage.getItem(legacy);
      if (value === null) continue;
      if (localStorage.getItem(legacy + suffix) === null) {
        localStorage.setItem(legacy + suffix, value);
      }
      localStorage.removeItem(legacy);
    }
  }
  return key + suffix;
}

/**
 * Read the agent used for the last new session.
 * Returns `null` when nothing is stored, on a server render (no
 * `window`), or when storage is inaccessible — never throws.
 */
export function readLastAgentId(resolvedViewer?: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const key = agentPreferenceStorageKey(LAST_AGENT_STORAGE_KEY, resolvedViewer);
    return key ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

/** Storage failure must not undo a successful session create. */
export function writeLastAgentId(agentId: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const key = agentPreferenceStorageKey(LAST_AGENT_STORAGE_KEY);
    if (!key) return false;
    window.localStorage.setItem(key, agentId);
    return true;
  } catch {
    return false;
  }
}
