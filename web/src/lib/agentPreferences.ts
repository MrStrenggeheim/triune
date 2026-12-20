// Modified for Triune.
// Reuse the legacy last selection until the first successful start.

const STORAGE_KEY = "omnigent:last-agent-id";

/**
 * Read the agent used for the last new session.
 * Returns `null` when nothing is stored, on a server render (no
 * `window`), or when storage is inaccessible — never throws.
 */
export function readLastAgentId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Storage failure must not undo a successful session create. */
export function writeLastAgentId(agentId: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(STORAGE_KEY, agentId);
    return true;
  } catch {
    return false;
  }
}
