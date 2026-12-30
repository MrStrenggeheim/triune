// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient } from "@tanstack/react-query";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as capabilities from "@/lib/capabilities";
import * as identity from "@/lib/identity";
import { readComposerDrafts, readQueuedMessages } from "@/lib/queuedMessagePersistence";
import { serializeReplyDraft } from "@/lib/replyDraft";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import {
  clearSessionDrafts,
  composerDraftRevision,
  getSessionDraft,
  setSessionDraft,
  waitForSessionDraftSave,
} from "@/lib/sessionDrafts";
import { peekUnsentSend } from "@/lib/unsentSends";
import { initChatStore, useChatStore } from "./chatStore";

const id = "direct-chat";
const chat = useChatStore.getState;
const replyDraft = {
  version: 1 as const,
  text: "latest",
  quotes: [{ before: "", text: "quoted", anchor: { conversationId: id, itemId: "source" } }],
};
const text = serializeReplyDraft(replyDraft);
const file = (body: string) =>
  new File([body], "note.txt", { type: "text/plain", lastModified: 1 });
function bytes(value: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(value);
  });
}
const events = vi.fn<() => Promise<Response>>();
const posts: RequestInit[] = [];
let pending: object[];
let client: QueryClient;
let owner: string;

function openChat() {
  initChatStore(client);
  useChatStore.setState({
    conversationId: id,
    boundAgentId: "agent",
    abortController: new AbortController(),
  });
}

function reload() {
  // Dispose subscriptions before simulating a cold boot with an empty in-memory queue.
  const database = indexedDB;
  vi.stubGlobal("indexedDB", undefined);
  initChatStore(client);
  useChatStore.setState({ conversationId: null, queuedMessages: [] });
  vi.stubGlobal("indexedDB", database);
  openChat();
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.spyOn(identity, "getCurrentUserId").mockReturnValue("writer");
  vi.spyOn(capabilities, "getCachedServerInfo").mockReturnValue({
    ...capabilities.FALLBACK_SERVER_INFO,
    durable_message_queue: true,
  });
  pending = [];
  posts.length = 0;
  events.mockReset();
  vi.spyOn(identity, "authenticatedFetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input), "http://local").pathname;
    if (init?.method === "POST") posts.push(init);
    if (path.endsWith("/events")) return events();
    if (path.endsWith("/resources/files")) return Response.json({ id: "stored", name: "note.txt" });
    if (path.endsWith("/items")) return Response.json({ data: [], has_more: false });
    if (path.endsWith("/queued-messages")) return Response.json({ data: [] });
    if (path.endsWith(id))
      return Response.json({
        id,
        status: "idle",
        queue_binding: "original",
        pending_inputs: pending,
      });
    throw new Error(`Unexpected request to ${path}`);
  });
  client = new QueryClient();
  client.setQueryData(["session", id], { id, queueBinding: "original" });
  owner = sessionMetadataAuthority();
  openChat();
});

afterEach(async () => {
  clearSessionDrafts();
  await waitForSessionDraftSave();
  vi.unstubAllGlobals();
  initChatStore(client);
  useChatStore.setState({ conversationId: null, queuedMessages: [] });
  client.clear();
  vi.restoreAllMocks();
});

it("keeps each direct send with its own attachments before releasing the composer or waiting on another POST", async () => {
  let acknowledge!: () => void;
  events.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        acknowledge = () => resolve(Response.json({ queued: true }));
      }),
  );
  events.mockResolvedValueOnce(Response.json({ queued: true }));
  const first = chat().send("", "agent", [file("first")], { stableId: "first" });
  await vi.waitFor(() => expect(events).toHaveBeenCalledOnce());
  const admitted = vi.fn();
  const second = chat().send(text, "agent", [file("other")], {
    stableId: "second",
    onAdmitted: admitted,
    replyDraft,
  });
  expect(admitted).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(admitted).toHaveBeenCalledOnce());
  expect(events).toHaveBeenCalledOnce();
  expect(chat().queuedMessages).toEqual([]);
  expect(peekUnsentSend(id)).toBeNull();
  const saved = await readQueuedMessages(owner);
  expect(saved).toMatchObject([
    { stableId: "first", awaitingReceipt: true, text: "" },
    { stableId: "second", awaitingReceipt: true, text, replyDraft },
  ]);
  expect(await Promise.all(saved.map((row) => bytes(row.files![0])))).toEqual(["first", "other"]);
  acknowledge();
  await Promise.all([first, second]);
  await vi.waitFor(async () => expect(await readQueuedMessages(owner)).toEqual([]));
});

it.each([true, false])(
  "restores an interrupted POST without automatic replay (server queue %s)",
  async (enabled) => {
    vi.mocked(capabilities.getCachedServerInfo).mockReturnValue({
      ...capabilities.FALLBACK_SERVER_INFO,
      durable_message_queue: enabled,
    });
    events.mockRejectedValue(new TypeError("disconnected"));
    pending = [{ item_id: "same", created_by: "someone-else", pending_id: "foreign", content: [] }];
    const replacement = file("newer");
    await chat().send(text, "agent", [file("first")], {
      stableId: "same",
      onAdmitted: () => setSessionDraft(id, { text, files: [replacement], replyDraft }),
      replyDraft,
    });
    expect(chat().queuedMessages).toMatchObject([
      { stableId: "same", requiresRetry: true, awaitingReceipt: true },
    ]);
    expect(chat().blocks.some((block) => block.type === "error")).toBe(true);
    reload();
    await vi.waitFor(() => expect(chat().queuedMessages).toHaveLength(1));
    const [restored] = chat().queuedMessages;
    expect(restored).toMatchObject({
      stableId: "same",
      text,
      replyDraft,
      queueBinding: "original",
    });
    expect(await bytes(restored.files![0])).toBe("first");
    expect(await bytes((await readComposerDrafts(owner)).get(id)!.files[0])).toBe("newer");
    chat().maybeFlushQueuedHead();
    chat().flushBackgroundQueues();
    expect(posts).toHaveLength(2);
    pending = [{ item_id: "same", created_by: "writer", pending_id: "exact", content: [] }];
    reload();
    await vi.waitFor(async () => expect(await readQueuedMessages(owner)).toEqual([]));
    expect(chat().queuedMessages).toEqual([]);
    expect(posts).toHaveLength(2);
  },
);

it("restores a policy refusal to durable composer storage before releasing the input", async () => {
  events.mockResolvedValue(Response.json({ queued: false, denied: true }));
  await chat().send(text, "agent", [file("exact")], { replyDraft, onAdmitted: vi.fn() });
  const restored = (await readComposerDrafts(owner)).get(id)!;
  expect(restored).toMatchObject({ text, replyDraft });
  expect(await bytes(restored.files[0])).toBe("exact");
  expect(chat().failedSendDraft).toMatchObject({ text, serverRefused: true });
  await vi.waitFor(async () => expect(await readQueuedMessages(owner)).toEqual([]));
});

it.each(["disconnect", "gateway", "missing acknowledgement"])(
  "keeps the posted bubble when an exact receipt settles a %s",
  async (failure) => {
    pending = [{ item_id: "sent", created_by: "writer", pending_id: "exact", content: [] }];
    if (failure === "disconnect") events.mockRejectedValue(new TypeError("disconnected"));
    else if (failure === "gateway")
      events.mockResolvedValue(Response.json({ error: { code: "unavailable" } }, { status: 503 }));
    else events.mockResolvedValue(Response.json({ queued: false }));
    const accepted = vi.fn();
    await chat().send("sent once", "agent", undefined, { stableId: "sent", onAccepted: accepted });
    expect(accepted).toHaveBeenCalledOnce();
    expect(chat().pendingUserMessages).toMatchObject([{ stableId: "sent", posted: true }]);
    expect(chat().blocks.some((block) => block.type === "error")).toBe(false);
    expect(chat().queuedMessages).toEqual([]);
    await vi.waitFor(async () => expect(await readQueuedMessages(owner)).toEqual([]));
    expect(posts).toHaveLength(1);
  },
);

it.each([true, false])(
  "retries the identical uploaded input after reload (server queue %s)",
  async (enabled) => {
    vi.mocked(capabilities.getCachedServerInfo).mockReturnValue({
      ...capabilities.FALLBACK_SERVER_INFO,
      durable_message_queue: enabled,
    });
    events.mockRejectedValue(new TypeError("disconnected"));
    await chat().send(text, "agent", [file("exact")], { replyDraft });
    const original = JSON.parse(String(posts[1].body)).data;
    expect(original.stable_id).toMatch(/^[a-f0-9]{32}$/);
    reload();
    await vi.waitFor(() => expect(chat().queuedMessages).toHaveLength(1));
    expect(chat().queuedMessages[0].serverContent).toEqual(original.content);
    expect(posts).toHaveLength(2);
    chat().steerMessage(chat().queuedMessages[0].queueId);
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    const retry = JSON.parse(String(posts[2].body));
    if (enabled) {
      expect(retry).toMatchObject({ stableId: original.stable_id, event: { data: original } });
    } else {
      expect(retry.data).toEqual(original);
      expect(new Headers(posts[2].headers).get("Idempotency-Key")).toBe(original.stable_id);
      await vi.waitFor(() =>
        expect(chat().queuedMessages[0]).toMatchObject({
          stableId: original.stable_id,
          awaitingReceipt: true,
          serverContent: original.content,
        }),
      );
      expect(posts).toHaveLength(3);
    }
  },
);

it.each([true, false])(
  "checks a late exact receipt before explicit Retry (server queue %s)",
  async (enabled) => {
    vi.mocked(capabilities.getCachedServerInfo).mockReturnValue({
      ...capabilities.FALLBACK_SERVER_INFO,
      durable_message_queue: enabled,
    });
    events.mockRejectedValue(new TypeError("disconnected"));
    await chat().send("sent once", "agent");
    const [held] = chat().queuedMessages;
    pending = [{ item_id: held.stableId, created_by: "writer", pending_id: "late", content: [] }];
    chat().steerMessage(held.queueId);
    await vi.waitFor(async () => expect(await readQueuedMessages(owner)).toEqual([]));
    expect(chat().queuedMessages).toEqual([]);
    expect(posts).toHaveLength(1);
  },
);

it.each(["offline", "stop", "permission", "steer"])(
  "holds only a proven offline send for automatic delivery (%s)",
  async (scenario) => {
    events.mockImplementation(async () => {
      if (scenario === "stop") {
        useChatStore.setState({
          interruptRequest: { requestId: "stop", responseId: null, phase: "sending" },
        });
        useChatStore.setState({ interruptRequest: null });
      } else if (scenario === "permission") {
        client.setQueryData(["session", id], { id, queueBinding: "original", permissionLevel: 1 });
      }
      return Response.json({ error: { code: "host_offline" } }, { status: 503 });
    });
    await chat().send(
      "keep me",
      "agent",
      undefined,
      scenario === "steer" ? { nativeChildAction: "steer", nativeChildTurnId: "observed" } : {},
    );
    expect(posts).toHaveLength(1);
    if (scenario === "steer")
      expect(JSON.parse(String(posts[0].body)).data).toMatchObject({
        native_child_action: "steer",
        response_id: "observed",
      });
    const [held] = chat().queuedMessages;
    expect(held.requiresRetry).toBe(scenario !== "offline");
    expect(!!held.waitingForHost).toBe(scenario === "offline");
  },
);

it("keeps the draft editable and shows the failure if IndexedDB cannot capture the file", async () => {
  const attachment = file("original");
  Object.defineProperty(attachment, "arrayBuffer", {
    value: async () => {
      throw new Error("Cannot read attachment");
    },
  });
  const admitted = vi.fn();
  await chat().send(text, "agent", [attachment], { replyDraft, onAdmitted: admitted });
  expect(admitted).not.toHaveBeenCalled();
  expect(chat().pendingUserMessages).toEqual([]);
  expect(chat().blocks.some((block) => block.type === "error")).toBe(true);
  expect(posts).toEqual([]);
});

it.each(["absent", "denied"])(
  "keeps both legacy Send attempts in the composer with %s storage, even after idle",
  async (storage) => {
    vi.mocked(capabilities.getCachedServerInfo).mockReturnValue(capabilities.FALLBACK_SERVER_INFO);
    const draft = { text, files: [file("original")], replyDraft };
    setSessionDraft(id, draft);
    await waitForSessionDraftSave();
    const database = indexedDB;
    vi.stubGlobal(
      "indexedDB",
      storage === "absent"
        ? undefined
        : {
            open: () => {
              throw new Error("Storage denied");
            },
          },
    );
    try {
      openChat();
      useChatStore.setState({ sessionStatus: "running" });
      const admitted = vi.fn(() => setSessionDraft(id, { text: "", files: [] }));
      const attemptSend = async () => {
        const result = await chat().enqueueMessage(
          text,
          draft.files,
          replyDraft,
          id,
          admitted,
          composerDraftRevision(draft),
        );
        expect(result).toBe(false);
        expect(getSessionDraft(id)).toBe(draft);
        expect(chat().queuedMessages).toEqual([]);
      };
      await attemptSend();
      await attemptSend();
      useChatStore.setState({ sessionStatus: "idle" });
      chat().maybeFlushQueuedHead();
      vi.stubGlobal("indexedDB", database);
      reload();
      await waitForSessionDraftSave();
      chat().maybeFlushQueuedHead();
      expect(await readQueuedMessages(owner)).toEqual([]);
      expect((await readComposerDrafts(owner)).get(id)?.text).toBe(text);
      expect(chat().queuedMessages).toEqual([]);
      expect(admitted).not.toHaveBeenCalled();
      expect(posts).toEqual([]);
    } finally {
      vi.stubGlobal("indexedDB", database);
    }
  },
);

it("flushes a legacy follow-up once after its attachment commits across an idle edge", async () => {
  vi.mocked(capabilities.getCachedServerInfo).mockReturnValue(capabilities.FALLBACK_SERVER_INFO);
  useChatStore.setState({ sessionStatus: "running" });
  const attachment = file("original");
  const draft = { text, files: [attachment], replyDraft };
  setSessionDraft(id, draft);
  await waitForSessionDraftSave();
  let release!: () => void;
  const bytesReady = new Promise<ArrayBuffer>((resolve) => {
    release = () => resolve(new TextEncoder().encode("original").buffer);
  });
  const read = vi.fn(() => bytesReady);
  Object.defineProperty(attachment, "arrayBuffer", { value: read });
  events.mockResolvedValue(Response.json({ queued: true }));
  const admitted = vi.fn();
  const submitted = chat().enqueueMessage(
    text,
    draft.files,
    replyDraft,
    id,
    admitted,
    composerDraftRevision(draft),
  );
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  useChatStore.setState({ sessionStatus: "idle" });
  chat().maybeFlushQueuedHead();
  expect(chat().pendingUserMessages).toEqual([]);
  expect(admitted).not.toHaveBeenCalled();
  expect(posts).toEqual([]);
  release();
  expect(await submitted).toBe(true);
  expect(admitted).toHaveBeenCalledOnce();
  expect((await readComposerDrafts(owner)).has(id)).toBe(false);
  await vi.waitFor(() => expect(events).toHaveBeenCalledOnce());
  chat().maybeFlushQueuedHead();
  expect(chat().queuedMessages).toEqual([]);
  expect(posts).toHaveLength(2);
  const event = JSON.parse(String(posts[1].body));
  expect(event.data.content).toMatchObject([{ file_id: "stored" }, { text }]);
  expect(new Headers(posts[1].headers).get("Idempotency-Key")).toBe(event.data.stable_id);
});

it("waits for server custody when storage cannot open", async () => {
  const database = indexedDB;
  vi.stubGlobal("indexedDB", {
    open() {
      throw new Error("Storage unavailable");
    },
  });
  try {
    openChat();
    const admitted = vi.fn();
    const accepted = vi.fn();
    events.mockResolvedValue(Response.json({ queued: true }));
    await chat().send("server only", "agent", undefined, {
      onAdmitted: admitted,
      onAccepted: accepted,
    });
    expect(admitted).not.toHaveBeenCalled();
    expect(accepted).toHaveBeenCalledOnce();
    expect(posts).toHaveLength(1);
  } finally {
    vi.stubGlobal("indexedDB", database);
  }
});
