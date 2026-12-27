// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { CostControlMode } from "@/components/CostRoutingControl";
import { showToast } from "@/components/ui/toast";
import { attachmentKey } from "@/lib/attachments";
import { getBasePath } from "@/lib/basePath";
import { getOmnigentServerIdentity } from "@/lib/host";
import { getCurrentUserId } from "@/lib/identity";
import { readQueuedMessages, writeQueuedMessages } from "@/lib/queuedMessagePersistence";
import { randomUUID } from "@/lib/randomUUID";
import type { LastSandboxRepo } from "@/lib/repoPreferences";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";

// Keep startup recovery until acceptance, including attachment bytes on reload.
export interface LaunchHarnessAccount {
  viewerId: string;
  hostId: string;
  harness: string;
  id: string | null;
}

export interface LandingDraft {
  createToken?: string;
  startupError?: string;
  // `?project=` context the draft was composed under ("" = plain visit).
  // A draft restored under a DIFFERENT project only brings back its text and
  // attachments — the agent/host/workspace slots are discarded so the new
  // project's stored defaults win (the prefill writes are fill-empty-only).
  project: string;
  message: string;
  files: File[];
  pickedAgentId: string | null;
  agentExplicitlySelected: boolean;
  selectedHostId: string | null;
  harnessAccount?: LaunchHarnessAccount;
  sandboxSelected: boolean;
  sandboxProvider: string | null;
  sandboxRepoSelections: LastSandboxRepo[];
  workspace: string;
  branchName: string;
  autoSeededBranch: string;
  permissionMode: string | null;
  approvalMode: string;
  bypassSandbox: boolean;
  cursorExecMode: string;
  agySkipMode: string;
  devinPermissionMode: string;
  pickedHarness: string | null;
  pickedModel: string;
  pickedEffort: string;
  costControlMode: CostControlMode;
  /** Agent whose permissions the user picked. A saved default must not replace that pick. */
  modePickedFor?: string | null;
  // Whether the agent / workspace slots still hold an untouched project-config
  // seed (drives the create's field omission). Parked so a same-project detour
  // neither turns an untouched seed into an "explicit" value nor the reverse.
  agentFromConfig: boolean;
  workspaceFromConfig: boolean;
}

export interface LandingDraftStore {
  owner: string;
  viewer: string | null;
  scope: string | null;
  pendingToken?: string;
  draft: LandingDraft | null;
  revision: number;
  // Legacy checkpoints omit the revision. Null explicitly means no files.
  fileRevision?: string | null;
  restoring: boolean;
  writes: Promise<void>;
  failed: boolean;
}

const stores = new Map<string, LandingDraftStore>();

export function landingDraftKey(draft: LandingDraft): string {
  return JSON.stringify({
    ...draft,
    createToken: undefined,
    startupError: undefined,
    files: draft.files.map(attachmentKey),
  });
}

function landingDraftScope(id?: string): string | null {
  const user = getCurrentUserId();
  const server = getOmnigentServerIdentity();
  if (!user || !server) return null;
  let tab = sessionStorage.getItem("omnigent.landingDraftTab");
  if (!tab) {
    tab = randomUUID();
    sessionStorage.setItem("omnigent.landingDraftTab", tab);
  }
  // The legacy key identifies a standalone root deployment only.
  if (server === location.origin && !getBasePath())
    return `initial-input:${location.origin}:${user}:${tab}${id ? `:draft:${id}` : ""}`;
  return "initial-input:" + JSON.stringify([server, getBasePath(), user, tab, id]);
}

export function getLandingDraftStore(id?: string): LandingDraftStore {
  const owner = sessionMetadataAuthority();
  const key = JSON.stringify([owner, id]);
  const existing = stores.get(key);
  if (existing) return existing;
  const store: LandingDraftStore = {
    owner,
    viewer: getCurrentUserId(),
    scope: null,
    draft: null,
    revision: 0,
    restoring: false,
    writes: Promise.resolve(),
    failed: false,
  };
  stores.set(key, store);
  try {
    store.scope = landingDraftScope(id);
    const saved = store.scope && sessionStorage.getItem(store.scope);
    if (saved) {
      const { fileRevision, ...draft } = JSON.parse(saved);
      if (
        typeof draft.message !== "string" ||
        !Array.isArray(draft.files) ||
        draft.files.length ||
        (fileRevision != null && (typeof fileRevision !== "string" || !fileRevision))
      )
        throw new Error("Invalid startup draft");
      store.draft = draft;
      store.fileRevision = fileRevision;
      store.restoring = fileRevision !== null;
    }
  } catch {
    store.failed = true;
    showToast("Couldn't restore the saved startup draft.");
  }
  return store;
}

export async function readLandingFiles(store: LandingDraftStore): Promise<File[]> {
  const { scope, fileRevision, draft } = store;
  if (!scope || !draft || fileRevision === null) return [];
  const [row] = await readQueuedMessages(scope);
  if (fileRevision === undefined) {
    if (
      row?.queueId === "initial-input" &&
      row.conversationId === "landing" &&
      row.text === draft.message
    )
      return row.files ?? [];
    if (!row?.files?.length) return [];
  } else if (
    row?.queueId === "initial-input:" + fileRevision &&
    row.conversationId === "landing" &&
    row.files?.length
  ) {
    return row.files;
  }
  throw new Error("Startup attachments do not match this draft");
}

const saveWarning =
  "Couldn't save the startup draft for reload. Keep this tab open until it is accepted.";

export function writeLandingDraft(
  draft: LandingDraft | null,
  store: LandingDraftStore,
): Promise<void> {
  const previous = store.draft;
  store.draft = draft;
  store.restoring = false;
  store.revision += 1;
  const { scope } = store;
  if (!scope) {
    store.failed = !!(draft?.message || draft?.files.length);
    return store.writes;
  }
  const files = draft?.files;
  const changed =
    store.failed ||
    files !== previous?.files ||
    (store.fileRevision === undefined && draft?.message !== previous?.message);
  if (changed) store.fileRevision = files?.length ? randomUUID() : null;
  const { fileRevision } = store;
  try {
    // Invalidate the previous file selection before any asynchronous byte reads.
    if (draft) sessionStorage.setItem(scope, JSON.stringify({ ...draft, files: [], fileRevision }));
    else sessionStorage.removeItem(scope);
    store.failed = false;
    const clearFiles =
      !fileRevision && (previous?.files.length || !draft) && typeof indexedDB !== "undefined";
    if (changed && (fileRevision || clearFiles)) {
      store.writes = store.writes
        .then(() =>
          writeQueuedMessages(
            scope,
            draft && fileRevision
              ? [
                  {
                    queueId: "initial-input:" + fileRevision,
                    conversationId: "landing",
                    text: "",
                    files,
                  },
                ]
              : [],
          ),
        )
        .catch(() => {
          if (store.fileRevision !== fileRevision) return;
          store.failed = true;
          showToast(saveWarning);
        });
    }
  } catch {
    store.failed = true;
    // A full tab store may still allow invalidating a superseded checkpoint.
    if (changed) {
      try {
        sessionStorage.removeItem(scope);
      } catch {
        // The same storage restriction can block both operations.
      }
    }
    showToast(saveWarning);
  }
  return store.writes;
}

/** Include unmounted panes and reject snapshots superseded during another save. */
export function landingDraftCheckpoint() {
  const owner = sessionMetadataAuthority();
  const pending = [...stores.values()].map((store) => ({
    store,
    writes: store.writes,
    revision: store.revision,
  }));
  return {
    saved: Promise.all(pending.map(({ writes }) => writes)),
    confirmed: () =>
      owner === sessionMetadataAuthority() &&
      pending.length === stores.size &&
      pending.every(
        ({ store, revision }) => store.revision === revision && !store.failed && !store.restoring,
      ),
  };
}

// Test-only document reset. A reload retains only the browser storage.
export function resetLandingDraft(preserveStorage = false): void {
  if (!preserveStorage)
    for (const store of stores.values()) if (store.scope) sessionStorage.removeItem(store.scope);
  stores.clear();
}
