import { useEffect, useSyncExternalStore } from "react";
import { useNavigate } from "@/lib/routing";
import { getBasePath } from "@/lib/basePath";
import { getOmnigentServerIdentity } from "@/lib/host";
import { getCurrentUserId, isLoginRedirectPending, subscribeIdentity } from "@/lib/identity";
import { getNotificationSnapshot, notify, toast } from "@/lib/notifications";
import { subagentName, subagentTaskDescription } from "@/lib/subagentActivity";
import { childStatus } from "@/shell/subagentStatus";
import type { ChildSessionInfo } from "./useChildSessions";

const prefix = "triune:failed-agent:v1:";
const seenInMemory = new Set<string>();
const rowScopes = new WeakMap<ChildSessionInfo, string>();
let watchingIdentity = false;

function getScope(): string | null {
  const viewer = getCurrentUserId();
  const server = getOmnigentServerIdentity();
  return viewer && server && !isLoginRedirectPending()
    ? prefix + JSON.stringify([server, getBasePath(), viewer]) + ":"
    : null;
}

function removeOutOfScopeFailures() {
  const scope = getScope();
  for (const { id } of getNotificationSnapshot().entries) {
    if (typeof id === "string" && id.startsWith(prefix) && (!scope || !id.startsWith(scope))) {
      toast.dismiss(id);
    }
  }
}

function claimFailure(id: string): boolean {
  if (seenInMemory.has(id)) return false;
  try {
    if (localStorage.getItem(id) !== null) return false;
    localStorage.setItem(id, "1");
  } catch {
    seenInMemory.add(id);
  }
  return true;
}

export function useFailedAgentNotifications(
  parentId: string | null,
  children: ChildSessionInfo[],
): void {
  const scope = useSyncExternalStore(subscribeIdentity, getScope, () => null);
  const navigate = useNavigate();

  useEffect(() => {
    removeOutOfScopeFailures();
    if (!scope || scope !== getScope()) return;

    for (const child of children) {
      // Cached child snapshots can outlive the account or server that fetched them.
      const rowScope = rowScopes.get(child);
      if (rowScope && rowScope !== scope) continue;
      rowScopes.set(child, scope);

      const dispatchId = child.failure_dispatch_id;
      if (
        !parentId ||
        child.statusUnavailable ||
        !dispatchId ||
        childStatus(child).activity !== "failed"
      ) {
        continue;
      }

      const id = scope + JSON.stringify([parentId, child.id, dispatchId]);
      if (!claimFailure(id)) continue;

      // History outlives the shelf, so its auth observer does too.
      if (!watchingIdentity) {
        watchingIdentity = true;
        subscribeIdentity(removeOutOfScopeFailures);
      }
      const task = subagentTaskDescription(child);
      const error = child.last_task_error?.message.trim() || "The agent task failed.";
      notify({
        id,
        type: "error",
        title: `${subagentName(child)} failed`,
        description: task ? `${task} · ${error}` : error,
        action: {
          label: "Open chat",
          onClick: () => {
            if (getScope() === scope) navigate(`/c/${encodeURIComponent(child.id)}`);
          },
        },
      });
    }
  }, [scope, parentId, children, navigate]);
}
