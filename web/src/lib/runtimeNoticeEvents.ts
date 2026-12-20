// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { Query, QueryClient } from "@tanstack/react-query";
import { resourceViewStorageScope } from "./resourceViewStorage";

const REFRESH_INTERVAL_MS = 500;
const schedules = new WeakMap<Query, { nextAt: number; scheduled: boolean }>();
const pendingReads = new WeakSet<Promise<unknown>>();

/** Invalidate only the delivering session's observations, including retained views. */
export function runtimeNoticesChanged(client: QueryClient, sessionId: string): void {
  const scope = resourceViewStorageScope();
  const queryKey = ["runtime-notices", scope, sessionId];
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (!query) return;
  query.invalidate();

  const current = () =>
    scope === resourceViewStorageScope() && client.getQueryCache().get(query.queryHash) === query;

  // A read started before publication can clear the invalidation with an old snapshot.
  const read = query.promise;
  if (read && query.state.fetchStatus !== "idle") {
    if (pendingReads.has(read)) return;
    pendingReads.add(read);
    const settled = () => {
      if (current() && query.promise === read) runtimeNoticesChanged(client, sessionId);
    };
    void read.then(settled, settled);
    return;
  }

  const visible = () => document.visibilityState !== "hidden" && query.isActive();
  if (!visible()) return;
  const schedule = schedules.get(query) ?? { nextAt: 0, scheduled: false };
  if (schedule.scheduled) return;
  schedules.set(query, schedule);
  const refresh = () => {
    schedule.scheduled = false;
    if (!current() || !visible() || !query.state.isInvalidated) return;
    schedule.nextAt = Date.now() + REFRESH_INTERVAL_MS;
    void client.refetchQueries({ queryKey, exact: true, type: "active" }, { cancelRefetch: false });
  };
  const delay = schedule.nextAt - Date.now();
  if (delay <= 0) refresh();
  else {
    schedule.scheduled = true;
    setTimeout(refresh, delay);
  }
}
