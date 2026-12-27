// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import * as identity from "@/lib/identity";
import { getSessionSlim } from "@/lib/sessionsApi";
import { nextWorkspaceOrder, sessionWorkspacePatch } from "@/lib/workspaceTransition";
import {
  bindConversationForTest,
  handleSessionEvent,
  initChatStore,
  releaseConversation,
  useChatStore,
} from "./chatStore";

const id = "target-chat";
const other = "visible-chat";
let client: QueryClient;
const fetchSession = vi.fn<() => Promise<Response>>();

function snapshot(switching: boolean, revision: string | null, harness = "claude-native") {
  return Response.json({
    id,
    status: "idle",
    agent_id: harness,
    harness,
    workspace: "/project",
    workspace_switching: switching,
    workspace_revision: revision,
  });
}

function event(operationId: string, switching: boolean) {
  handleSessionEvent({ type: "session_workspace", conversationId: id, operationId, switching }, id);
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  initChatStore(client);
  vi.spyOn(identity, "authenticatedFetch").mockImplementation(fetchSession);
});

afterEach(() => {
  releaseConversation(id);
  releaseConversation(other);
  client.clear();
  vi.restoreAllMocks();
  fetchSession.mockReset();
});

it("settles a reservation on target refresh and rejects a delayed reconnect snapshot", async () => {
  const { get, set } = bindConversationForTest(id);
  fetchSession.mockResolvedValueOnce(snapshot(true, "first"));
  await get().refreshSessionState(id);
  expect(get().workspaceSwitching).toBe(true);
  let deliver!: (r: Response) => void;
  fetchSession.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        deliver = resolve;
      }),
  );
  const delayed = getSessionSlim(id);
  fetchSession.mockResolvedValueOnce(snapshot(false, null));
  await get().refreshSessionState(id);
  expect(get().workspaceSwitching).toBe(false);
  deliver(snapshot(true, "first"));
  const stale = await delayed;
  set((s) => sessionWorkspacePatch(s, stale));
  event("first", true);
  expect(get().workspaceSwitching).toBe(false);
  expect(get().sessionHarness).toBe("claude-native");
});

it("ignores an old blocked GET and a repeated start after terminal delivery", async () => {
  const { get } = bindConversationForTest(id);
  let deliver!: (r: Response) => void;
  fetchSession.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        deliver = resolve;
      }),
  );
  const pending = get().refreshSessionState(id);
  await vi.waitFor(() => expect(fetchSession).toHaveBeenCalledOnce());
  event("first", false);
  deliver(snapshot(true, "first"));
  await pending;
  event("first", true);
  expect(get().workspaceSwitching).toBe(false);
});

it("keeps a newer workspace blocked across stale completion, earlier reads and navigation", async () => {
  const { get } = bindConversationForTest(id);
  const oldRead = nextWorkspaceOrder();
  fetchSession.mockImplementation(async () => snapshot(true, "second"));
  await get().refreshSessionState(id);
  bindConversationForTest(other);
  event("first", false);
  expect(get().workspaceSwitching).toBe(true);
  await vi.waitFor(() => expect(get().workspaceObservation?.operationId).toBe("second"));
  get().setWorkspaceSwitching(id, false, { order: oldRead, operationId: "first" });
  expect(get().workspaceSwitching).toBe(true);
  expect(useChatStore.getState().workspaceSwitching).toBe(false);
  event("second", false);
  expect(get().workspaceSwitching).toBe(false);
  expect(useChatStore.getState().conversationId).toBe(other);
});

it("checks an unknown late start against current server state and keeps queued work for review", async () => {
  const { get } = bindConversationForTest(id, { boundAgentId: "agent", sessionStatus: "running" });
  get().enqueueMessage("Review this before sending");
  event("another", false);
  fetchSession.mockResolvedValueOnce(snapshot(false, null));
  event("missed", true);
  expect(get().workspaceSwitching).toBe(true);
  await vi.waitFor(() => expect(get().workspaceSwitching).toBe(false));
  expect(get().queuedMessages.find((m) => m.conversationId === id)).toMatchObject({
    requiresRetry: true,
  });
});

it("holds through a preflight read and an unconfirmed rollback until restoration", async () => {
  const { get } = bindConversationForTest(id);
  get().setWorkspaceSwitching(id, true, {
    order: nextWorkspaceOrder(),
    operationId: "folder",
    local: true,
  });
  fetchSession.mockResolvedValueOnce(snapshot(false, null));
  await get().refreshSessionState(id);
  expect(get().workspaceSwitching).toBe(true);
  event("folder", false);
  expect(get().workspaceSwitching).toBe(false);
  fetchSession.mockResolvedValueOnce(snapshot(true, "reservation"));
  await get().refreshSessionState(id);
  fetchSession.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await get().refreshSessionState(id);
  expect(get().workspaceSwitching).toBe(true);
  fetchSession.mockResolvedValueOnce(snapshot(false, null, "codex-native"));
  await get().refreshSessionState(id);
  expect(get().workspaceSwitching).toBe(false);
  expect(get().sessionHarness).toBe("codex-native");
});

it("applies an in-flight confirmation only to the original conversation entry", async () => {
  const { get } = bindConversationForTest(id, { workspaceSwitching: true });
  let deliver!: (r: Response) => void;
  fetchSession.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        deliver = resolve;
      }),
  );
  const pending = get().refreshSessionState(id);
  await vi.waitFor(() => expect(fetchSession).toHaveBeenCalledOnce());
  const visible = bindConversationForTest(other, {
    workspaceSwitching: true,
    sessionHarness: "codex-native",
  });
  deliver(snapshot(false, null));
  await pending;
  expect(get().workspaceSwitching).toBe(false);
  expect(visible.get()).toMatchObject({ workspaceSwitching: true, sessionHarness: "codex-native" });
});

it("accepts a workspace POST after a read of its reservation, never after a successor", async () => {
  const { get } = bindConversationForTest(id);
  const order = nextWorkspaceOrder();
  get().setWorkspaceSwitching(id, true, { order, operationId: "folder", local: true });
  fetchSession.mockResolvedValueOnce(snapshot(true, "folder"));
  await get().refreshSessionState(id);
  const completed = { order, operationId: "folder", settles: "folder" };
  get().setWorkspaceSwitching(id, false, completed);
  expect(get().workspaceSwitching).toBe(false);
  fetchSession.mockResolvedValueOnce(snapshot(true, "successor"));
  await get().refreshSessionState(id);
  get().setWorkspaceSwitching(id, false, completed);
  expect(get().workspaceSwitching).toBe(true);
});
