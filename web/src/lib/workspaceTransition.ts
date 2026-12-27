// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { Session } from "./types";

// Stamp reads at dispatch, before a slow response or history backfill can
// overtake a later event. Only observations for the same chat are compared.
let sequence = 0;
export function nextWorkspaceOrder() {
  return ++sequence;
}

export interface WorkspaceObservation {
  order: number;
  operationId?: string | null;
  local?: boolean;
  settles?: string;
}

interface WorkspaceState {
  workspaceSwitching: boolean;
  workspaceObservation: WorkspaceObservation | null;
}

export function workspacePatch(
  state: WorkspaceState,
  switching: boolean,
  incoming: WorkspaceObservation,
): Partial<WorkspaceState> {
  const previous = state.workspaceObservation;
  let observation = incoming;
  if (previous && observation.order < previous.order) {
    // A terminal POST can outlive a read of its own reservation. It cannot
    // settle a different operation that started while the POST was in flight.
    if (switching || !observation.settles || observation.settles !== previous.operationId)
      return {};
    observation = { ...observation, order: nextWorkspaceOrder() };
  }
  // The workspace POST can still be in preflight when a concurrent GET reads idle.
  if (
    previous?.local &&
    observation.operationId !== previous.operationId &&
    observation.settles !== previous.operationId
  )
    return {};
  return {
    workspaceSwitching: switching,
    // A native switch restores the previous workspace revision (often null).
    // Retain the identity of the completed operation for delayed start events.
    workspaceObservation:
      !switching && !observation.operationId && previous?.operationId
        ? { ...observation, operationId: previous.operationId }
        : observation,
  };
}

export const workspaceReads = new WeakMap<Session, number>();

export function sessionWorkspacePatch(state: WorkspaceState, session: Session) {
  const order = workspaceReads.get(session);
  if (order === undefined || session.workspaceSwitching === undefined) return {};
  return workspacePatch(state, session.workspaceSwitching, {
    order,
    operationId: session.workspaceRevision,
  });
}
