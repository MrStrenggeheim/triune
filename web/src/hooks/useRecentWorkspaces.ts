// Modified for Triune.
// localStorage-backed recent workspace directories, keyed per host
// (paths are host-specific). Feeds the combobox "Recent" group.

import { useCallback, useMemo, useState } from "react";

const STORAGE_KEY = "triune:recent-workspaces";
const ORDERED_STORAGE_KEY = "triune:recent-workspace-order";
const MAX_PER_HOST = 8;
const MAX_ORDERED = 64;

// Map of host_id -> most-recent-first list of absolute paths.
type RecentMap = Record<string, string[]>;
interface RecentWorkspace {
  hostId: string;
  path: string;
}

function readAll(): RecentMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return {};
    // Keep only string[] values; drop anything malformed so a
    // corrupted entry can't crash the picker.
    const out: RecentMap = {};
    for (const [host, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(list)) {
        out[host] = list.filter((x): x is string => typeof x === "string");
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(map: RecentMap): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Quota exceeded or storage disabled — non-fatal; recents just
    // stop persisting until the next successful write.
  }
}

export function readRecentWorkspaces(hostId: string | null): string[] {
  return hostId === null ? [] : (readAll()[hostId] ?? []);
}

function readOrderedWorkspaces(): RecentWorkspace[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(ORDERED_STORAGE_KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter(
          (entry): entry is RecentWorkspace =>
            entry && typeof entry.hostId === "string" && typeof entry.path === "string",
        )
      : [];
  } catch {
    return [];
  }
}

export function readRecentWorkspacePairs(hostIds: readonly string[]): RecentWorkspace[] {
  const byHost = readAll();
  const allowed = new Set(hostIds);
  const ordered = readOrderedWorkspaces().filter(
    ({ hostId, path }) => allowed.has(hostId) && byHost[hostId]?.includes(path),
  );
  // Older data records ordering only within each host. Keep that order and show
  // the older entries after the pairs with known cross-host ordering.
  const legacy = hostIds.flatMap((hostId) =>
    (byHost[hostId] ?? []).map((path) => ({ hostId, path })),
  );
  const seen = new Set<string>();
  return [...ordered, ...legacy].filter(({ hostId, path }) => {
    const key = JSON.stringify([hostId, path]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface RecentWorkspaces {
  /** Most-recent-first absolute paths used on this host. */
  recent: string[];
  /**
   * Record ``path`` as the newest recent for the current host.
   * De-duplicates (moves an existing entry to the front) and caps
   * the list. No-op when ``hostId`` is null or the path is blank.
   */
  addRecent: (path: string) => void;
}

/**
 * Track recently-used workspace directories for one host.
 *
 * @param hostId Host whose recents to read/write, e.g.
 *   ``"host_a1b2..."``. ``null`` yields an empty list and a no-op
 *   ``addRecent`` (nothing is host-scoped yet).
 * @returns The host's recent paths plus an ``addRecent`` recorder.
 */
export function useRecentWorkspaces(hostId: string | null): RecentWorkspaces {
  // Bumped by addRecent to recompute after a write; the host's list is read
  // synchronously below, not hydrated via an effect.
  const [revision, setRevision] = useState(0);

  // Read synchronously and keyed on hostId so ``recent`` is always consistent
  // with the current host on the same render. A prior effect-based hydration
  // lagged one render behind hostId, which let a consumer briefly observe the
  // previous host's paths right after a host switch (a cross-host leak).
  const recent = useMemo(() => {
    void revision;
    return readRecentWorkspaces(hostId);
  }, [hostId, revision]);

  const addRecent = useCallback(
    (path: string) => {
      if (hostId === null) return;
      const trimmed = path.trim();
      if (!trimmed) return;
      const all = readAll();
      const existing = all[hostId] ?? [];
      const next = [trimmed, ...existing.filter((p) => p !== trimmed)].slice(0, MAX_PER_HOST);
      all[hostId] = next;
      writeAll(all);
      try {
        const ordered = readOrderedWorkspaces().filter(
          (entry) =>
            entry.hostId !== hostId || (entry.path !== trimmed && next.includes(entry.path)),
        );
        window.localStorage.setItem(
          ORDERED_STORAGE_KEY,
          JSON.stringify([{ hostId, path: trimmed }, ...ordered].slice(0, MAX_ORDERED)),
        );
      } catch {
        // The original per-host list remains available when order cannot be saved.
      }
      setRevision((r) => r + 1);
    },
    [hostId],
  );

  return { recent, addRecent };
}
