// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { CostControlMode } from "@/components/CostRoutingControl";
import { showToast } from "@/components/ui/toast";
import { attachmentKey } from "@/lib/attachments";
import { isMessageItem, type ConversationItem } from "@/lib/conversationItems";
import { getBasePath } from "@/lib/basePath";
import { getOmnigentServerIdentity } from "@/lib/host";
import { authenticatedFetch, getCurrentUserId } from "@/lib/identity";
import { CLIENT_CREATE_TOKEN_LABEL } from "@/lib/tempConversationId";
import type { SessionListWireItem } from "@/lib/sessionListCache";
import { readQueuedMessages, writeQueuedMessages } from "@/lib/queuedMessagePersistence";
import { randomUUID } from "@/lib/randomUUID";
import type { LastSandboxRepo } from "@/lib/repoPreferences";
import {
  getSessionSlim,
  fetchSessionItemsAround,
  fetchSessionItemsPage,
  sessionMetadataAuthority,
} from "@/lib/sessionsApi";
import type { QueuedMessage } from "@/store/chatStore";
import type { Session } from "@/lib/types";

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
  baseBranch?: string;
  baseBranchEdited?: boolean;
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
  knownSessions?: Map<string, string>;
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

function landingDraftScope(id?: string, singleUser = false): string | null {
  const user = getCurrentUserId();
  const server = getOmnigentServerIdentity();
  if ((!user && !singleUser) || !server) return null;
  let tab = sessionStorage.getItem("omnigent.landingDraftTab");
  if (!tab) {
    tab = randomUUID();
    sessionStorage.setItem("omnigent.landingDraftTab", tab);
  }
  // The legacy key identifies a standalone root deployment only.
  if (user && server === location.origin && !getBasePath())
    return `initial-input:${location.origin}:${user}:${tab}${id ? `:draft:${id}` : ""}`;
  return "initial-input:" + JSON.stringify([server, getBasePath(), user, tab, id]);
}

export function getLandingDraftStore(id?: string, singleUser = false): LandingDraftStore {
  const owner = sessionMetadataAuthority();
  const key = JSON.stringify([owner, id, !getCurrentUserId() && singleUser]);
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
    store.scope = landingDraftScope(id, singleUser);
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

export async function readLandingFiles({
  scope,
  fileRevision,
  draft,
}: Pick<LandingDraftStore, "scope" | "fileRevision"> & {
  draft: Pick<LandingDraft, "message"> | null;
}): Promise<File[]> {
  if (!scope || !draft || fileRevision === null) return [];
  const rows = await readQueuedMessages(scope);
  const row = rows.find((item) => item.queueId === fileRow(fileRevision).queueId);
  if (fileRevision === undefined) {
    if (
      row?.queueId === "initial-input" &&
      row.conversationId === "landing" &&
      row.text === draft.message
    )
      return row.files ?? [];
    if (!rows.length) return [];
  } else if (
    row?.queueId === "initial-input:" + fileRevision &&
    row.conversationId === "landing" &&
    row.files?.length
  ) {
    return row.files;
  }
  throw new Error("Startup attachments do not match this draft");
}

function fileRow(revision?: string | null): QueuedMessage {
  return {
    queueId: revision ? "initial-input:" + revision : "initial-input",
    conversationId: "landing",
    text: "",
  };
}

export interface SavedLandingSend {
  token: string;
  durable: boolean;
  sessionId?: string;
  draft: LandingDraft;
  target: string;
  time: number;
  scope: string;
  fileRevision: string | null;
}

const sendPrefix = (store: LandingDraftStore) => "triune.landingSend:" + store.owner + ":";
export const landingSendsChanged = "triune:landing-sends-changed";

export function savedLandingSends(store: LandingDraftStore): SavedLandingSend[] {
  if (!store.scope || store.owner !== sessionMetadataAuthority()) return [];
  const prefix = sendPrefix(store);
  const sends: SavedLandingSend[] = [];
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue;
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    try {
      const send = JSON.parse(raw);
      if (
        key !== prefix + send.token ||
        !/^[0-9a-f]{32}$/.test(send.token) ||
        send.draft?.createToken !== send.token ||
        typeof send.draft.message !== "string" ||
        typeof send.draft.project !== "string" ||
        !Array.isArray(send.draft.files) ||
        send.draft.files.length ||
        !Array.isArray(send.draft.sandboxRepoSelections) ||
        typeof send.target !== "string" ||
        typeof send.time !== "number" ||
        typeof send.scope !== "string" ||
        typeof send.durable !== "boolean" ||
        (send.sessionId !== undefined && (typeof send.sessionId !== "string" || !send.sessionId)) ||
        (send.fileRevision !== null && typeof send.fileRevision !== "string")
      )
        throw new Error("Invalid saved send");
      sends.push(send);
    } catch {
      showToast("Couldn't read one of the saved sends from this browser.");
    }
  }
  return sends;
}

/** Only explicit sends outlive the tab. File revisions are committed before Send is enabled. */
export function retainLandingSend(
  store: LandingDraftStore,
  draft: LandingDraft & { createToken: string },
  target: string,
  durable: boolean,
): SavedLandingSend | null {
  if (!store.scope) return null;
  const send: SavedLandingSend = {
    token: draft.createToken,
    durable,
    draft: { ...draft, files: [] },
    target,
    time: Date.now(),
    scope: store.scope,
    fileRevision: store.fileRevision ?? null,
  };
  localStorage.setItem(sendPrefix(store) + send.token, JSON.stringify(send));
  window.dispatchEvent(new Event(landingSendsChanged));
  return send;
}

export function rememberLandingSession(store: LandingDraftStore, token: string, sessionId: string) {
  (store.knownSessions ??= new Map()).set(token, sessionId);
  const key = sendPrefix(store) + token;
  try {
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      localStorage.setItem(key, JSON.stringify({ ...JSON.parse(raw), sessionId }));
      window.dispatchEvent(new Event(landingSendsChanged));
    }
  } catch {
    showToast("Couldn't save the chat confirmation in this browser.");
  }
}

/** The create label correlates a session. An empty list cannot prove a lost POST failed. */
export async function findLandingSendSession(
  store: LandingDraftStore,
  token: string,
  knownSession?: string,
): Promise<string | null> {
  if (store.owner !== sessionMetadataAuthority()) throw new Error("Viewer changed");
  const confirmed = store.knownSessions?.get(token) ?? knownSession;
  if (confirmed) return confirmed;
  const params = new URLSearchParams({
    visibility: "all",
    include_archived: "true",
    sort_by: "created_at",
    limit: "100",
  });
  const cursors = new Set<string>();
  let match: string | null = null;
  // Each response supplies the next cursor. Check archived chats too before allowing a retry.
  /* oxlint-disable no-await-in-loop */
  for (;;) {
    if (store.owner !== sessionMetadataAuthority()) throw new Error("Viewer changed");
    const response = await authenticatedFetch(`/v1/sessions?${params}`);
    if (!response.ok) throw new Error("Could not check the session list");
    const page = (await response.json()) as {
      data: (SessionListWireItem & { branch?: unknown })[];
      has_more: boolean;
      last_id?: string;
    };
    if (!Array.isArray(page.data) || typeof page.has_more !== "boolean")
      throw new Error("Invalid session list");
    for (const row of page.data) {
      if (
        row.parent_session_id != null ||
        row.branch != null ||
        (row.owner && store.viewer && row.owner !== store.viewer) ||
        row.labels?.[CLIENT_CREATE_TOKEN_LABEL] !== token
      )
        continue;
      if (!row.id || (match && match !== row.id)) throw new Error("Ambiguous session match");
      match = row.id;
    }
    if (!page.has_more) {
      if (store.owner !== sessionMetadataAuthority()) throw new Error("Viewer changed");
      if (match) rememberLandingSession(store, token, match);
      return match ?? store.knownSessions?.get(token) ?? null;
    }
    if (!page.last_id || cursors.has(page.last_id)) throw new Error("Incomplete session list");
    cursors.add(page.last_id);
    params.set("after", page.last_id);
  }
  /* oxlint-enable no-await-in-loop */
}

export function releaseLandingSend(store: LandingDraftStore, send: SavedLandingSend) {
  try {
    localStorage.removeItem(sendPrefix(store) + send.token);
  } catch {
    showToast("Couldn't remove the recovery copy from this browser.");
    return;
  }
  window.dispatchEvent(new Event(landingSendsChanged));
  if (send.fileRevision && (send.scope !== store.scope || send.fileRevision !== store.fileRevision))
    void removeUnusedLandingFiles(store, send.scope, send.fileRevision).catch(() =>
      showToast("Couldn't remove the saved startup attachments from this browser."),
    );
}

/** Match startup_inputs.initial_input_id (UUIDv5, URL namespace) or the legacy stable send ID. */
async function landingInputId(send: SavedLandingSend, sessionId: string): Promise<string> {
  if (!send.durable) return send.token;
  const namespace = "6ba7b8119dad11d180b400c04fd430c8";
  const name = new TextEncoder().encode("initial-input:" + sessionId);
  const input = new Uint8Array(16 + name.length);
  for (let i = 0; i < 16; i++) input[i] = parseInt(namespace.slice(i * 2, i * 2 + 2), 16);
  input.set(name, 16);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", input));
  hash[6] = (hash[6] & 15) | 80;
  hash[8] = (hash[8] & 63) | 128;
  return Array.from(hash.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function confirmLandingInput(
  store: LandingDraftStore,
  send: SavedLandingSend,
  id: string,
): Promise<Session | undefined> {
  if (store.owner !== sessionMetadataAuthority()) return;
  const itemId = await landingInputId(send, id);
  if (store.owner !== sessionMetadataAuthority()) return;
  const session = await getSessionSlim(id, {
    routingGuard: { isCurrent: () => false, onApplied: () => {} },
  });
  if (
    store.owner !== sessionMetadataAuthority() ||
    session.id !== id ||
    session.labels?.[CLIENT_CREATE_TOKEN_LABEL] !== send.token
  )
    return;
  const refusal = session.lastTaskError;
  if (
    refusal?.code === "runner_rejected_event" &&
    (refusal.item_id ? refusal.item_id === itemId : session.status === "failed")
  )
    return;
  const own = (author?: string | null) => (author ?? "local") === (store.viewer ?? "local");
  if (
    !session.pendingInputs?.some(
      (input) => input.itemId === itemId && !input.communication && own(input.createdBy),
    )
  ) {
    const matches = (item: ConversationItem) =>
      isMessageItem(item) &&
      item.role === "user" &&
      !item.communication &&
      !item.is_meta &&
      item.status !== "failed" &&
      item.response_id !== "pending_input" &&
      own(item.created_by) &&
      (item.input_stable_id === itemId ||
        item.settled_input_id === itemId ||
        (item.user_authored === true && item.id === itemId));
    const recent = await fetchSessionItemsPage(id, {});
    if (!recent.items.some(matches)) {
      if (
        !send.durable &&
        store.owner === sessionMetadataAuthority() &&
        !recent.hasMore &&
        recent.items.length === 0 &&
        !session.pendingInputs?.length &&
        session.status === "idle" &&
        !session.archived &&
        !session.workspaceSwitching &&
        !session.parentSessionId &&
        !session.branch &&
        (session.permissionLevel === 4 ||
          (session.permissionLevel === null && (!store.viewer || store.viewer === "local")))
      ) {
        const target = JSON.parse(send.target);
        if (
          !target.sandboxSelected &&
          target.selectedHostId &&
          target.workspaceTrimmed &&
          session.hostId === target.selectedHostId &&
          session.workspace === target.workspaceTrimmed &&
          session.agentId === target.effectiveAgentId &&
          (!target.selectedProject || target.configProjectId) &&
          (session.projectId ?? null) === (target.configProjectId ?? null)
        )
          return session;
      }
      if (!recent.hasMore || store.owner !== sessionMetadataAuthority()) return;
      const page = await fetchSessionItemsAround(id, itemId);
      if (!page.items.some(matches)) return;
    }
  }
  if (store.owner !== sessionMetadataAuthority()) return;
  releaseLandingSend(store, send);
  if (store.draft?.createToken === send.token) await writeLandingDraft(null, store);
  return undefined;
}

async function removeUnusedLandingFiles(
  store: LandingDraftStore,
  scope: string,
  revision: string | undefined,
) {
  // Another submission can reference the same selection (for example after editing its text).
  const prefix = sendPrefix(store);
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue;
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    const saved: SavedLandingSend = JSON.parse(raw);
    if (saved.scope === scope && saved.fileRevision === revision) return;
  }
  await writeQueuedMessages(scope, [], [fileRow(revision)]);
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
  const previousRevision = store.fileRevision;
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
    if (changed && (fileRevision || previousRevision || previous?.files.length)) {
      store.writes = store.writes
        .then(async () => {
          if (fileRevision)
            await writeQueuedMessages(scope, [{ ...fileRow(fileRevision), files }], []);
          if (previousRevision || (previousRevision === undefined && previous?.files.length))
            await removeUnusedLandingFiles(store, scope, previousRevision);
        })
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
