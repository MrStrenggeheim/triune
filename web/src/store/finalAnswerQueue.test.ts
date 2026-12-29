// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { shouldQueueSend } from "@/lib/messageQueue";
import { setMobileChatAccess } from "@/lib/host";
import * as sessions from "@/lib/sessionsApi";
import { sessionUpdatesSocket } from "@/lib/sessionUpdatesSocket";
import type { Session } from "@/lib/types";
import {
  bindConversationForTest,
  initChatStore,
  pumpStreamEvents,
  useChatStore,
} from "./chatStore";
import { conversationRegistry } from "./conversationRegistry";

const id = "final-answer";
const idle: Session = {
  id,
  agentId: "agent",
  agentName: null,
  status: "idle",
  createdAt: 0,
  title: null,
  items: [],
  permissionLevel: null,
  parentSessionId: null,
  subAgentName: null,
  kind: "default",
};
const running: Session = { ...idle, status: "running", activeResponseId: "turn" };
const originalSend = useChatStore.getState().send;

afterEach(() => {
  setMobileChatAccess(undefined);
  useChatStore.getState().abortController?.abort();
  conversationRegistry.clear();
  useChatStore.setState({ send: originalSend, queuedMessages: [] });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function openTurn() {
  vi.useFakeTimers();
  const client = new QueryClient();
  initChatStore(client);
  const read = vi.spyOn(sessions, "getSessionSlim").mockResolvedValue(idle);
  vi.spyOn(sessionUpdatesSocket, "supportsTranscripts").mockReturnValue(true);
  const controller = new AbortController();
  const send = vi.fn().mockResolvedValue(undefined);
  useChatStore.setState({ send });
  const { get, set } = bindConversationForTest(id, {
    abortController: controller,
    boundAgentId: "agent",
    status: "streaming",
    sessionStatus: "running",
    activeResponse: { responseId: "turn", state: "streaming", error: null },
  });
  async function emit(event: string, data: object) {
    const bytes = new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const stream = new ReadableStream<Uint8Array>({
      start(sink) {
        sink.enqueue(bytes);
        sink.close();
      },
    });
    await pumpStreamEvents(id, stream, controller, set, get);
  }
  const answer = () =>
    emit("response.output_item.done", {
      item: {
        id: "answer",
        type: "message",
        role: "assistant",
        response_id: "turn",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Done" }],
      },
    });
  const status = (value: string, responseId = "turn") =>
    emit("session.status", { conversation_id: id, status: value, response_id: responseId });
  return { client, get, set, send, read, emit, answer, status };
}

it.each(["normal", "lost idle", "lost both", "late running"])(
  "restores immediate admission after %s",
  async (edge) => {
    const { get, read, answer, emit, status } = openTurn();
    if (edge === "lost both") await answer();
    if (edge === "lost idle")
      await emit("response.completed", { id: "turn", status: "completed", output: [] });
    if (edge === "normal" || edge === "late running") await status("idle");
    if (edge === "late running") await status("running");
    await vi.advanceTimersByTimeAsync(3500);
    const state = get();
    expect(shouldQueueSend(id, state.status, state.sessionStatus, state.queuedMessages)).toBe(
      false,
    );
    expect(read).toHaveBeenCalledTimes(edge === "normal" ? 0 : 1);
  },
);

it("keeps a follow-up through continued work and drains the same input once", async () => {
  const { get, read, send, answer } = openTurn();
  read.mockResolvedValueOnce(running);
  await answer();
  get().enqueueMessage("Next");
  const queued = get().queuedMessages[0]!;
  await vi.advanceTimersByTimeAsync(500);
  get().maybeFlushQueuedHead();
  expect(send).not.toHaveBeenCalled();
  expect(get().queuedMessages).toEqual([queued]);
  await vi.advanceTimersByTimeAsync(3000);
  get().maybeFlushQueuedHead();
  get().maybeFlushQueuedHead();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![3]).toMatchObject({ stableId: queued.stableId });
});

it("keeps queued input on withdrawal and resumes only with renewed permission", async () => {
  const { get, send, status } = openTurn();
  get().enqueueMessage("Unsent draft");
  const queued = get().queuedMessages[0]!;
  setMobileChatAccess(() => false);
  await status("idle");
  await vi.advanceTimersByTimeAsync(3500);
  get().maybeFlushQueuedHead();
  get().flushBackgroundQueues();
  expect(send).not.toHaveBeenCalled();
  expect(get().queuedMessages).toEqual([queued]);
  setMobileChatAccess(() => true);
  get().maybeFlushQueuedHead();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]![3]).toMatchObject({ stableId: queued.stableId });
});

it("discards idle reads overtaken by a tool delta or a newer turn", async () => {
  const { get, answer, status, read, emit } = openTurn();
  let resolve!: (session: Session) => void;
  read.mockReturnValueOnce(
    new Promise<Session>((done) => {
      resolve = done;
    }),
  );
  await answer();
  await vi.advanceTimersByTimeAsync(500);
  await emit("response.function_call_output.delta", { call_id: "tool", delta: "more" });
  resolve(idle);
  await vi.advanceTimersByTimeAsync(5);
  expect(get().sessionStatus).toBe("running");
  await status("running", "next");
  await vi.advanceTimersByTimeAsync(3500);
  expect(get().activeResponse).toMatchObject({ responseId: "next", state: "streaming" });
  expect(read).toHaveBeenCalledTimes(1);
});

it("rechecks an unscoped busy queue even when the answer was lost", async () => {
  const { client, get, set, send } = openTurn();
  set({ activeResponse: null });
  client.setQueryData(["session", id], running);
  get().enqueueMessage("Next");
  await vi.advanceTimersByTimeAsync(500);
  get().maybeFlushQueuedHead();
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(["idle", "running", "overtaken"])(
  "rechecks an idle local queue blocked by a running snapshot (%s)",
  async (edge) => {
    const { client, get, set, send, read, status } = openTurn();
    set({ activeResponse: null });
    client.setQueryData(["session", id], running);
    get().enqueueMessage("Next");
    await status("idle");
    let resolve!: (session: Session) => void;
    read.mockReturnValueOnce(
      new Promise<Session>((done) => {
        resolve = done;
      }),
    );
    get().maybeFlushQueuedHead();
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledOnce();
    if (edge === "overtaken") await status("running", "next");
    resolve(edge === "running" ? running : idle);
    await vi.advanceTimersByTimeAsync(5);
    get().maybeFlushQueuedHead();
    get().maybeFlushQueuedHead();
    expect(send).toHaveBeenCalledTimes(edge === "idle" ? 1 : 0);
    expect(get().queuedMessages).toHaveLength(edge === "idle" ? 0 : 1);
  },
);

it("preserves the queue through an unavailable read and a runner launch", async () => {
  const { get, read, send, set } = openTurn();
  set({ activeResponse: null, status: "idle" });
  read.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({
    ...idle,
    status: "launching",
  });
  get().enqueueMessage("Next");
  await vi.advanceTimersByTimeAsync(3500);
  get().maybeFlushQueuedHead();
  expect(read).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
  expect(get().queuedMessages).toHaveLength(1);
});
