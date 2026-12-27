// Modified for Triune.
import { agentPreferenceStorageKey, DEFAULT_AGENT_STORAGE_KEY } from "./agentPreferences";

export { DEFAULT_AGENT_STORAGE_KEY };

/** When unset, new sessions follow the last successful launch. */
export function readDefaultAgentId(resolvedViewer?: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const key = agentPreferenceStorageKey(DEFAULT_AGENT_STORAGE_KEY, resolvedViewer);
    return key ? window.localStorage.getItem(key)?.trim() || null : null;
  } catch {
    return null;
  }
}

/** Return false on storage failure so Settings can keep the previous selection. */
export function writeDefaultAgentId(agentId: string | null): boolean {
  if (typeof window === "undefined") return false;
  try {
    const key = agentPreferenceStorageKey(DEFAULT_AGENT_STORAGE_KEY);
    if (!key) return false;
    const value = agentId?.trim();
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
