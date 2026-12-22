import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

const id = "conv_two_tabs";

async function openTab() {
  // Separate module graphs give each tab its own registry and Stop latch.
  vi.resetModules();
  const { bindConversationForTest, handleSessionEvent } = await import("./chatStore");
  const { get } = bindConversationForTest(id, {
    sessionHarness: "codex-native",
    isNativeTerminalSession: true,
    sessionStatus: "running",
    status: "streaming",
    activeResponse: { responseId: "codex_first", state: "streaming", error: null },
  });
  return {
    get,
    running: (responseId: string) =>
      handleSessionEvent({
        type: "session_status",
        conversationId: id,
        status: "running",
        responseId,
      }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps a stale tab's repeated Stop scoped while a successor runs in another tab", async () => {
  const stale = await openTab();
  const current = await openTab();
  current.running("codex_next");
  expect(stale.get().activeResponse?.responseId).toBe("codex_first");
  stale.get().enqueueMessage("keep queued");
  const queued = stale.get().queuedMessages;
  expect(queued).toHaveLength(1);

  let release!: (response: Response) => void;
  const receipt = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const posts: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/events")) {
      posts.push(JSON.parse(String(init?.body)));
      return receipt;
    }
    return Response.json({ id, status: "idle" });
  });

  const pending = stale.get().stop(id);
  stale.running("codex_first");
  await stale.get().stop(id);
  expect(stale.get().interruptRequest?.phase).toBe("sending");
  stale.running("codex_next");
  release(Response.json({ response_id: "codex_first", interrupt_outcome: "superseded" }));
  await pending;

  expect(posts).toEqual([{ type: "interrupt", data: { response_id: "codex_first" } }]);
  for (const tab of [stale, current]) {
    expect(tab.get().interruptRequest).toBeNull();
    expect(tab.get().sessionStatus).toBe("running");
    expect(tab.get().activeResponse?.responseId).toBe("codex_next");
  }
  expect(stale.get().queuedMessages).toEqual(queued);
});

it("releases the next draft when a native turn consumes a steer across reconnect", async () => {
  vi.resetModules();
  vi.stubGlobal("WebSocket", undefined);
  const { bindConversationForTest, handleSessionEvent, initChatStore, startStreamPump } =
    await import("./chatStore");
  const client = new QueryClient();
  initChatStore(client);
  const controller = new AbortController();
  const { get, set } = bindConversationForTest(id, {
    boundAgentId: "agent",
    abortController: controller,
    sessionHarness: "codex-native",
    isNativeTerminalSession: true,
    status: "streaming",
    sessionStatus: "running",
    activeResponse: { responseId: "codex_first", state: "streaming", error: null },
  });
  const posts: string[] = [];
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = String(url).split("?")[0]!;
    if (path.endsWith("/events")) {
      posts.push(JSON.parse(String(init?.body)).data.content[0].text);
      return Response.json({ queued: true, pending_id: "pending_" + posts.length });
    }
    if (path.endsWith("/stream"))
      return new Response(stream.readable, { headers: { "Content-Type": "text/event-stream" } });
    if (path.endsWith("/items")) return Response.json({ data: [], has_more: false });
    if (path === "/v1/sessions/" + id)
      return Response.json({
        id,
        status: "running",
        active_response_id: "resp_steer",
        last_total_tokens: 123,
      });
    throw new Error("Unexpected request " + url);
  });
  get().enqueueMessage("next");
  get().enqueueMessage("steer");
  get().steerMessage(get().queuedMessages[1]!.queueId);
  await vi.waitFor(() => expect(posts).toEqual(["steer"]));
  const pump = startStreamPump(id, controller, set, get, new Set(), true);
  onTestFinished(async () => {
    controller.abort();
    await stream.writable.close();
    await pump;
    client.clear();
  });
  await vi.waitFor(() => expect(get().tokensUsed).toBe(123));
  expect(get().activeResponse?.responseId).toBe("codex_first");
  handleSessionEvent(
    {
      type: "session_input_consumed",
      itemId: "native_steer",
      clearedPendingId: "pending_1",
      itemType: "message",
      data: { role: "user", user_authored: true, content: [{ type: "input_text", text: "steer" }] },
    },
    id,
  );
  get().maybeFlushQueuedHead();
  expect(get().queuedMessages.map((message) => message.text)).toEqual(["next"]);
  handleSessionEvent({
    type: "session_status",
    conversationId: id,
    status: "idle",
    responseId: "codex_first",
  });
  get().maybeFlushQueuedHead();
  await vi.waitFor(() => expect(posts).toEqual(["steer", "next"]));
});
