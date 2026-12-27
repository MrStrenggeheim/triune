// Modified for Triune.
// Vitest cases for `parseEvent` — the raw-SSE-JSON → typed-event mapping —
// and `withStallGuard` — the byte-level silence watchdog.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEvent, withStallGuard } from "./sse";
import type {
  ElicitationResolved,
  MessageDone,
  ReasoningDone,
  SessionStatusEvent,
  SessionSupersededEvent,
  TextDelta,
} from "./events";

it("carries an exact peer delivery marker only on a saved error", () => {
  const receiptId = "a".repeat(32);
  const item = {
    type: "error",
    id: "saved-error",
    position: 2,
    response_id: `startup_${receiptId}`,
    source: "execution",
    code: "startup_input_failed",
    message: "Input was rejected",
  };
  expect(
    parseEvent("response.output_item.done", {
      item: { ...item, data: { peer_delivery_issue: receiptId } },
    }),
  ).toMatchObject({
    type: "error",
    peerDeliveryIssue: receiptId,
    itemId: item.id,
    responseId: item.response_id,
    error: { code: item.code, message: item.message },
    position: item.position,
  });
  expect(
    parseEvent("response.output_item.done", { item: { ...item, peer_delivery_issue: receiptId } }),
  ).not.toHaveProperty("peerDeliveryIssue");
  expect(
    parseEvent("response.output_item.done", {
      item: { ...item, data: { peer_delivery_issue: "not-an-id" } },
    }),
  ).not.toHaveProperty("peerDeliveryIssue");
});

describe("withStallGuard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** An upstream byte stream the test feeds, plus a cancel probe. */
  function upstream(): {
    stream: ReadableStream<Uint8Array>;
    push: (s: string) => void;
    cancelled: () => boolean;
  } {
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
      cancel() {
        cancelled = true;
      },
    });
    return {
      stream,
      push: (s) => ctrl!.enqueue(new TextEncoder().encode(s)),
      cancelled: () => cancelled,
    };
  }

  it("passes chunks through while bytes flow, then trips on silence", async () => {
    const up = upstream();
    let stalled = 0;
    const reader = withStallGuard(up.stream, {
      stallMs: 1_000,
      onStall: () => (stalled += 1),
    }).getReader();

    // Bytes inside the window pass through and re-arm the timer.
    up.push("a");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("a");
    await vi.advanceTimersByTimeAsync(900);
    up.push("b");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("b");
    expect(stalled).toBe(0);

    // Silence past the window: the upstream is cancelled and the guarded
    // stream ends cleanly (done, not an error) — the same shape as a
    // transport drop, which consumers answer with a reconnect.
    const pending = reader.read();
    await vi.advanceTimersByTimeAsync(1_100);
    expect((await pending).done).toBe(true);
    expect(stalled).toBe(1);
    expect(up.cancelled()).toBe(true);
  });

  it("propagates a consumer cancel upstream without tripping", async () => {
    const up = upstream();
    let stalled = 0;
    const guarded = withStallGuard(up.stream, { stallMs: 1_000, onStall: () => (stalled += 1) });

    await guarded.cancel();
    expect(up.cancelled()).toBe(true);

    // The armed timer was cleared: silence after cancel is not a stall.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stalled).toBe(0);
  });
});

describe("parseEvent — response.failed", () => {
  const response = {
    id: "resp_failed",
    status: "failed",
    model: "polly",
    error: { code: "ValueError", message: "The harness failed." },
  };

  it("preserves the failure source alongside the response's agent identity", () => {
    expect(parseEvent("response.failed", { source: "harness", response })).toMatchObject({
      type: "response_failed",
      source: "harness",
      response,
    });
  });

  it("does not invent a source when the server omits it", () => {
    const event = parseEvent("response.failed", { response });
    expect(event).toMatchObject({ type: "response_failed", response });
    expect(event).not.toHaveProperty("source");
  });
});

describe("parseEvent — native Codex aside availability", () => {
  const type = "session.codex_side_chat.availability_changed";

  // TRIUNE-FULL-AUDIT-5153dcb7979a2f
  it.skip.each([true, false])(
    "reads the exact child and availability value (%s)",
    (terminalOnly) => {
      expect(parseEvent(type, { conversation_id: "aside", terminal_only: terminalOnly })).toEqual({
        type: "session_codex_side_chat_availability_changed",
        conversationId: "aside",
        terminalOnly,
      });
    },
  );

  // TRIUNE-FULL-AUDIT-ea8db26f116020
  it.skip("rejects an unscoped or non-boolean marker", () => {
    expect(parseEvent(type, { terminal_only: true })).toBeNull();
    expect(parseEvent(type, { conversation_id: "aside", terminal_only: "1" })).toBeNull();
  });
});

describe("parseEvent — response.output_text.delta", () => {
  // TRIUNE-FULL-AUDIT-384bc9c53f00dc
  it.skip("parses a plain delta with no streaming identifiers", () => {
    // Ordinary in-process task streaming: only `delta` is present, and
    // the native-scoping fields stay undefined so downstream treats it
    // as response-scoped (not message-scoped) text.
    const ev = parseEvent("response.output_text.delta", { delta: "Hi" });
    expect(ev).toEqual({
      type: "text_delta",
      delta: "Hi",
      messageId: undefined,
      index: undefined,
      final: undefined,
    } satisfies TextDelta);
  });

  // TRIUNE-FULL-AUDIT-456d22ea98a383
  it.skip("threads message_id / index / final for claude-native streaming", () => {
    const ev = parseEvent("response.output_text.delta", {
      delta: "Hel",
      message_id: "m1",
      index: 0,
      final: false,
    });
    // All three native fields surface so the store can scope, order, and
    // finalize the in-flight buffer. index 0 and final false must NOT be
    // coerced to undefined (they're meaningful falsy values).
    expect(ev).toEqual({
      type: "text_delta",
      delta: "Hel",
      messageId: "m1",
      index: 0,
      final: false,
    } satisfies TextDelta);
  });

  // TRIUNE-FULL-AUDIT-9ff5e5e796aa8b
  it.skip("ignores wrong-typed streaming identifiers rather than poisoning the buffer", () => {
    const ev = parseEvent("response.output_text.delta", {
      delta: "x",
      message_id: 7,
      index: "0",
      final: "yes",
    });
    // A malformed field is dropped (left undefined), so the delta still
    // renders as plain text instead of keying a buffer on garbage.
    expect(ev).toEqual({
      type: "text_delta",
      delta: "x",
      messageId: undefined,
      index: undefined,
      final: undefined,
    } satisfies TextDelta);
  });

  // TRIUNE-FULL-AUDIT-85d1724049005b
  it.skip("returns null when delta is not a string", () => {
    expect(parseEvent("response.output_text.delta", { delta: { text: "bad" } })).toBeNull();
  });
});

// TRIUNE-FULL-AUDIT-33ecd110550b2b
it.skip("decodes complete positioned amendments without converting an edit into a second append", () => {
  const item = {
    id: "saved",
    type: "message",
    position: 0,
    response_id: "turn",
    content: [{ type: "output_text", text: "amended" }],
  };
  expect(parseEvent("response.output_item.updated", { item })).toMatchObject({
    type: "session_item_updated",
    item,
    position: 0,
  });
  expect(
    parseEvent("response.output_item.updated", { item: { ...item, position: undefined } }),
  ).toBeNull();
});

describe("parseEvent — lifecycle item enrichment", () => {
  const item = {
    id: "task-return",
    type: "resource_event",
    response_id: "task-response",
    resource_type: "session",
    resource_id: "child",
    event_type: "session.subagent.returned",
    resource: { dispatch_id: "dispatch", result_text: "**Verified** report" },
  };
  // TRIUNE-FULL-AUDIT-f2d1d6c6f4c515
  it.skip("carries an enriched persisted item without creating another completed item", () => {
    expect(parseEvent("response.output_item.updated", { item })).toEqual({
      type: "session_item_updated",
      item,
    });
  });
  // TRIUNE-FULL-AUDIT-08b376c517c413
  it.skip.each([
    { ...item, id: "" },
    { ...item, response_id: undefined },
    { ...item, resource_id: "" },
    { ...item, type: "message" },
  ])("rejects incomplete or unrelated replacement payloads", (invalid) => {
    expect(parseEvent("response.output_item.updated", { item: invalid })).toBeNull();
  });
});

describe("parseEvent — native shell inventory", () => {
  // TRIUNE-FULL-AUDIT-e9df68a1be9460
  it.skip("preserves an authoritative live count without implying a turn status", () => {
    expect(
      parseEvent("session.background_tasks", {
        conversation_id: "chat",
        background_task_count: 1,
        background_tasks: [
          { id: "command", type: "shell", command: "sleep 180", status: "running" },
        ],
      }),
    ).toEqual({
      type: "session_background_tasks",
      conversationId: "chat",
      backgroundTaskCount: 1,
      backgroundTasks: [{ id: "command", type: "shell", command: "sleep 180", status: "running" }],
    });
  });
  // TRIUNE-FULL-AUDIT-5047b3b2b64a6e
  it.skip("clears stale details when the authoritative count reaches zero", () => {
    expect(
      parseEvent("session.background_tasks", {
        conversation_id: "chat",
        background_task_count: 0,
        background_tasks: [{ id: "old" }],
      }),
    ).toEqual({
      type: "session_background_tasks",
      conversationId: "chat",
      backgroundTaskCount: 0,
      backgroundTasks: [],
    });
  });
  // TRIUNE-FULL-AUDIT-21c0528dd14fc9
  it.skip.each([-1, 1.5, "1", null])("rejects invalid inventory counts", (count) => {
    expect(
      parseEvent("session.background_tasks", {
        conversation_id: "chat",
        background_task_count: count,
      }),
    ).toBeNull();
  });
});

describe("parseEvent — response.output_item.done (message)", () => {
  // TRIUNE-FULL-AUDIT-cf14a275f1693f
  it.skip("carries the native preview id finalized by the item", () => {
    const ev = parseEvent("response.output_item.done", {
      message_id: "codex:thread_1:turn_1:agentMessage:item_1",
      item: {
        id: "it_1",
        type: "message",
        response_id: "resp_1",
        content: [{ type: "output_text", text: "done" }],
      },
    });
    expect(ev).toEqual({
      type: "message_done",
      content: [{ type: "output_text", text: "done" }],
      itemId: "it_1",
      responseId: "resp_1",
      messageId: "codex:thread_1:turn_1:agentMessage:item_1",
    } satisfies MessageDone);
  });
});

describe("parseEvent — response.output_item.done (reasoning)", () => {
  // TRIUNE-FULL-AUDIT-ce8eddc9b64aef
  it.skip("parses a persisted reasoning item into reasoning_done", () => {
    // A settled thought mirrored by a native harness (claude-native
    // thinking blocks) or persisted by an SDK turn. Content/summary
    // blocks join with "\n\n", matching the history path
    // (`itemsToBlocks.reasoningToBlock`).
    const ev = parseEvent("response.output_item.done", {
      item: {
        id: "it_1",
        type: "reasoning",
        response_id: "resp_1",
        model: "claude-native-ui",
        summary: [{ type: "summary_text", text: "a summary" }],
        content: [
          { type: "reasoning_text", text: "first thought" },
          { type: "reasoning_text", text: "second thought" },
        ],
      },
    });
    expect(ev).toEqual({
      type: "reasoning_done",
      text: "first thought\n\nsecond thought",
      summary: "a summary",
      itemId: "it_1",
      responseId: "resp_1",
    } satisfies ReasoningDone);
  });

  it("drops a reasoning item with no readable text (redacted)", () => {
    // Redacted reasoning carries only encrypted content — nothing a
    // user could read on any surface, so no dead section is emitted.
    const ev = parseEvent("response.output_item.done", {
      item: {
        id: "it_1",
        type: "reasoning",
        response_id: "resp_1",
        summary: [],
        content: null,
        encrypted_content: "opaque",
      },
    });
    expect(ev).toBeNull();
  });
});

describe("parseEvent — session.superseded", () => {
  it("parses the carrier + redirect target", () => {
    const ev = parseEvent("session.superseded", {
      conversation_id: "conv_old",
      target_conversation_id: "conv_new",
      reason: "clear",
    });
    expect(ev).toEqual({
      type: "session_superseded",
      conversationId: "conv_old",
      targetConversationId: "conv_new",
      reason: "clear",
    } satisfies SessionSupersededEvent);
  });

  // TRIUNE-FULL-AUDIT-232d6a09754f6b
  it.skip("returns null when the target conversation id is missing", () => {
    expect(parseEvent("session.superseded", { conversation_id: "conv_old" })).toBeNull();
  });

  it("returns null when the carrier conversation id is missing", () => {
    expect(parseEvent("session.superseded", { target_conversation_id: "conv_new" })).toBeNull();
  });
});

describe("parseEvent — session.status (blocked_on)", () => {
  function blockedOn(data: Record<string, unknown>): string | undefined {
    const ev = parseEvent("session.status", {
      conversation_id: "conv_a",
      status: "running",
      ...data,
    });
    return (ev as SessionStatusEvent | null)?.blockedOn;
  }

  it("threads the reason so the indicator can name what the agent is parked on", () => {
    expect(blockedOn({ blocked_on: "permission prompt" })).toBe("permission prompt");
  });

  it("leaves it undefined when absent (the session is not parked)", () => {
    expect(blockedOn({})).toBeUndefined();
  });

  it("ignores an empty or non-string reason rather than rendering a blank one", () => {
    expect(blockedOn({ blocked_on: "" })).toBeUndefined();
    expect(blockedOn({ blocked_on: 7 })).toBeUndefined();
  });
});

describe("parseEvent — session.status (background_task_count)", () => {
  function bgCount(data: Record<string, unknown>): number | undefined {
    const ev = parseEvent("session.status", { conversation_id: "conv_a", status: "idle", ...data });
    return (ev as SessionStatusEvent | null)?.backgroundTaskCount;
  }

  // TRIUNE-FULL-AUDIT-5abdf79e6f878d
  it.skip("threads a positive count so the indicator can show 'N background tasks still running'", () => {
    expect(bgCount({ background_task_count: 3 })).toBe(3);
  });

  // TRIUNE-FULL-AUDIT-2861faca8a8bd2
  it.skip("keeps an explicit 0 (authoritative clear) rather than collapsing it to undefined", () => {
    // A Stop hook reporting zero remaining shells must reach the store as `0`
    // so the sticky tally clears; `undefined` would leave a finished shell's
    // indicator stuck on screen.
    expect(bgCount({ background_task_count: 0 })).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-e7f2bfecc8c3ac
  it.skip("leaves the count undefined when the field is absent (no information)", () => {
    // The PTY-activity `idle` carries no count; absent must stay sticky-safe
    // (undefined), distinct from an authoritative 0.
    expect(bgCount({})).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-efe9a07bbffb2d
  it.skip("ignores a non-numeric or negative count", () => {
    expect(bgCount({ background_task_count: "2" })).toBeUndefined();
    expect(bgCount({ background_task_count: -1 })).toBeUndefined();
  });
});

describe("parseEvent — session.status (background_tasks detail)", () => {
  function bgTasks(data: Record<string, unknown>) {
    const ev = parseEvent("session.status", { conversation_id: "conv_a", status: "idle", ...data });
    return (ev as SessionStatusEvent | null)?.backgroundTasks;
  }

  // TRIUNE-FULL-AUDIT-23634ce4cfe2e4
  it.skip("threads the per-shell detail so the UI can list the shells", () => {
    expect(
      bgTasks({
        background_task_count: 2,
        background_tasks: [
          {
            id: "a",
            type: "shell",
            status: "running",
            description: "Wait for CI",
            command: "sleep 120",
          },
          { description: "Build check" },
        ],
      }),
    ).toEqual([
      {
        id: "a",
        type: "shell",
        status: "running",
        description: "Wait for CI",
        command: "sleep 120",
      },
      { description: "Build check" },
    ]);
  });

  // TRIUNE-FULL-AUDIT-b63dfe65886977
  it.skip("drops non-object entries and entries with no usable string field", () => {
    expect(
      bgTasks({ background_tasks: ["garbage", 5, null, { description: "keep me" }, { id: 42 }] }),
    ).toEqual([{ description: "keep me" }]);
  });

  // TRIUNE-FULL-AUDIT-663387acdd538e
  it.skip("preserves exact native shell identity and typed controls through live and snapshot parsing", () => {
    const shell = {
      id: "launch",
      type: "shell",
      status: "running",
      command: "same command",
      source: "codex_native",
      session_id: "conv_a",
      terminal_id: "slot",
      resource_id: "launch",
      output_preview: "Latest output",
      resource_url: "/v1/sessions/conv_a/resources/shells/codex_native/launch",
      can_open: true,
      can_stop: false,
      stop_disabled_reason: "unsupported",
      stop_url: "/v1/sessions/conv_a/resources/shells/codex_native/launch/stop",
      stop_method: "POST",
      exit_code: 0,
    };
    expect(bgTasks({ background_tasks: [shell] })).toEqual([shell]);
    expect(
      parseEvent("session.background_tasks", {
        conversation_id: "conv_a",
        background_task_count: 1,
        background_tasks: [shell],
      }),
    ).toMatchObject({ backgroundTasks: [shell] });
    expect(
      bgTasks({
        background_tasks: [
          {
            id: "launch",
            source: "unknown",
            can_open: "true",
            can_stop: 1,
            stop_method: "GET",
            exit_code: "0",
            resource_id: 7,
          },
        ],
      }),
    ).toEqual([{ id: "launch" }]);
  });

  // TRIUNE-FULL-AUDIT-3df762f5d6dfd9
  it.skip("leaves detail undefined when absent, not an array, or empty after filtering", () => {
    expect(bgTasks({})).toBeUndefined();
    expect(bgTasks({ background_tasks: "nope" })).toBeUndefined();
    expect(bgTasks({ background_tasks: [] })).toBeUndefined();
    expect(bgTasks({ background_tasks: ["junk", 1] })).toBeUndefined();
  });
});

describe("parseEvent — session.mcp_startup", () => {
  it("parses a per-server startup map for the MCP startup band", () => {
    const ev = parseEvent("session.mcp_startup", {
      conversation_id: "conv_a",
      servers: {
        safe: { status: "failed", error: "handshake failed" },
        "storage-console": { status: "starting", error: null },
      },
    });
    expect(ev).toEqual({
      type: "session_mcp_startup",
      conversationId: "conv_a",
      servers: {
        safe: { status: "failed", error: "handshake failed" },
        "storage-console": { status: "starting", error: null },
      },
    });
  });

  it("skips entries with unknown statuses instead of dropping the frame", () => {
    // A partial map still updates the band; a bogus status must not reach
    // the store where it would render an unknown state.
    const ev = parseEvent("session.mcp_startup", {
      conversation_id: "conv_a",
      servers: {
        ok: { status: "ready" },
        bad: { status: "exploded" },
      },
    });
    expect(ev).toEqual({
      type: "session_mcp_startup",
      conversationId: "conv_a",
      servers: { ok: { status: "ready", error: null } },
    });
  });

  // TRIUNE-FULL-AUDIT-e61720103067e2
  it.skip("rejects frames without a conversation id or servers map", () => {
    expect(parseEvent("session.mcp_startup", { servers: {} })).toBeNull();
    expect(
      parseEvent("session.mcp_startup", { conversation_id: "conv_a", servers: "nope" }),
    ).toBeNull();
  });
});

describe("parseEvent — response.output_item.done error level", () => {
  it("lifts level: info onto the error event and omits it otherwise", () => {
    const item = {
      id: "err_1",
      response_id: "resp_1",
      type: "error",
      source: "harness",
      code: "codex_thread_reset",
      message: "Codex started a fresh thread.",
    };
    const info = parseEvent("response.output_item.done", { item: { ...item, level: "info" } });
    expect(info).toMatchObject({
      type: "error",
      error: { code: "codex_thread_reset", level: "info" },
    });
    const plain = parseEvent("response.output_item.done", { item });
    const plainError = plain?.type === "error" ? plain.error : null;
    expect(plainError).not.toBeNull();
    expect(plainError).not.toHaveProperty("level");
  });

  it("keeps a classified item's title, cause and remediation for the live card", () => {
    const message =
      'Pi model error: 404 {"type":"error","error":{"type":"not_found_error",' +
      '"message":"model: anthropic/claude-opus-4-8"}}';
    const item = {
      id: "err_2",
      response_id: "resp_2",
      type: "error",
      source: "execution",
      code: "RuntimeError",
      message,
      title: "Model unavailable",
      cause: message,
      remediation: "Choose a different model with the model picker or /model.",
    };
    const ev = parseEvent("response.output_item.done", { item });
    expect(ev).toMatchObject({
      type: "error",
      source: "execution",
      itemId: "err_2",
      responseId: "resp_2",
      error: {
        code: "RuntimeError",
        message,
        title: "Model unavailable",
        cause: message,
        remediation: item.remediation,
      },
    });
    const error = ev?.type === "error" ? ev.error : null;
    expect(error).not.toHaveProperty("level");
  });
});

describe("parseEvent — response.compaction.in_progress", () => {
  // TRIUNE-FULL-AUDIT-817b25f8348479
  it.skip("threads started_at so the elapsed counter anchors to the true start", () => {
    // The server stamps every re-announcement of a long compaction with the
    // FIRST report's wall-clock time; parse must surface it or the spinner
    // restarts from each event's receive time (and from ~0 after a reload).
    const ev = parseEvent("response.compaction.in_progress", { started_at: 1_700_000_123 });
    expect(ev).toEqual({ type: "compaction_in_progress", startedAtS: 1_700_000_123 });
  });

  // TRIUNE-FULL-AUDIT-c636fec64196b0
  it.skip("omits startedAtS when the emitter does not track a start", () => {
    const ev = parseEvent("response.compaction.in_progress", {});
    expect(ev).toEqual({ type: "compaction_in_progress" });
  });
});

describe("parseEvent — response.elicitation_resolved", () => {
  it("keeps the verdict the server delivered", () => {
    // A prompt answered on another surface (native terminal popup, second
    // tab, approve page) resolves with a real verdict. Dropping it here is
    // what forced every such card to the ambiguous "Resolved elsewhere"
    // pill instead of Approved/Rejected.
    const ev = parseEvent("response.elicitation_resolved", {
      elicitation_id: "elic_1",
      action: "accept",
    });
    expect(ev).toEqual({
      type: "elicitation_resolved",
      elicitationId: "elic_1",
      action: "accept",
    } satisfies ElicitationResolved);
  });

  it("omits a missing or unknown action rather than inventing one", () => {
    // Tool-result auto-resolves publish no action; a malformed value must
    // not leak through as a fake verdict.
    const noAction = parseEvent("response.elicitation_resolved", {
      elicitation_id: "elic_2",
    });
    expect(noAction).toEqual({
      type: "elicitation_resolved",
      elicitationId: "elic_2",
    } satisfies ElicitationResolved);
    const junkAction = parseEvent("response.elicitation_resolved", {
      elicitation_id: "elic_3",
      action: "explode",
    });
    expect(junkAction).toEqual({
      type: "elicitation_resolved",
      elicitationId: "elic_3",
    } satisfies ElicitationResolved);
  });

  it("keeps the unanswered reason on a verdict-less clear", () => {
    // The server's deferred clear (hook stopped waiting, nobody answered)
    // says why there is no verdict; dropping it rendered the same
    // "Resolved elsewhere" pill as an answer given on another surface.
    const ev = parseEvent("response.elicitation_resolved", {
      elicitation_id: "elic_4",
      reason: "unanswered",
    });
    expect(ev).toEqual({
      type: "elicitation_resolved",
      elicitationId: "elic_4",
      reason: "unanswered",
    } satisfies ElicitationResolved);
    const junkReason = parseEvent("response.elicitation_resolved", {
      elicitation_id: "elic_5",
      reason: "because",
    });
    expect(junkReason).toEqual({
      type: "elicitation_resolved",
      elicitationId: "elic_5",
    } satisfies ElicitationResolved);
    // A verdict and a no-verdict reason are exclusive: the verdict wins.
    const both = parseEvent("response.elicitation_resolved", {
      elicitation_id: "elic_6",
      action: "decline",
      reason: "unanswered",
    });
    expect(both).toEqual({
      type: "elicitation_resolved",
      elicitationId: "elic_6",
      action: "decline",
    } satisfies ElicitationResolved);
  });
});

// TRIUNE-FULL-AUDIT-ab04ff5db36412
it.skip("parses workspace transition admission events without interpreting them as agent turns", () => {
  expect(
    parseEvent("session.workspace", {
      conversation_id: "chat",
      switching: true,
      operation_id: "switch",
    }),
  ).toEqual({
    type: "session_workspace",
    conversationId: "chat",
    switching: true,
    operationId: "switch",
  });
});

it("retains saved preview identity and phase for only the second of two same-turn previews", () => {
  const previewIds = ["native-first", "native-second"];
  const previews = previewIds.map((message_id) =>
    parseEvent("response.output_text.delta", {
      delta: "progress",
      message_id,
      response_id: "turn",
      index: 0,
    }),
  );
  expect(previews.map((event) => (event?.type === "text_delta" ? event.messageId : null))).toEqual(
    previewIds,
  );
  const saved = parseEvent("response.output_item.done", {
    item: {
      id: "saved-second",
      type: "message",
      role: "assistant",
      response_id: "turn",
      phase: "commentary",
      stream_message_id: "native-second",
      content: [{ type: "output_text", text: "Second progress" }],
    },
  });
  expect(saved).toMatchObject({
    type: "message_done",
    itemId: "saved-second",
    messageId: "native-second",
    phase: "commentary",
  });
});

describe("canonical transcript wire metadata", () => {
  it("preserves native identity, canonical order, phase and server time together", () => {
    const item = {
      id: "answer",
      type: "message",
      role: "assistant",
      response_id: "turn",
      position: 42,
      created_at: 123,
      phase: "final_answer",
      stream_message_id: "native-answer",
      content: [{ type: "output_text", text: "Answer" }],
    };
    expect(parseEvent("response.output_item.done", { item })).toMatchObject({
      type: "message_done",
      itemId: "answer",
      position: 42,
      createdAtS: 123,
      phase: "final_answer",
      messageId: "native-answer",
      committedItem: item,
    });
  });

  it("keeps revision and epoch separate from the canonical position cursor", () => {
    expect(
      parseEvent("session.sync", {
        phase: "complete",
        reset: true,
        last_position: 42,
        item_count: 12,
        last_item_id: "tail",
        stream_epoch: "epoch",
        item_revision: 99,
        reset_revision: 98,
      }),
    ).toEqual({
      type: "session_sync",
      phase: "complete",
      reset: true,
      lastPosition: 42,
      itemCount: 12,
      lastItemId: "tail",
      streamEpoch: "epoch",
      itemRevision: 99,
      resetRevision: 98,
    });
  });

  // TRIUNE-FULL-AUDIT-813973cfa11259
  it.skip.each([
    {},
    { window_start_position: -1 },
    { window_start_position: 1.5 },
    { window_item_count: 10001 },
    { window_item_count: -1 },
    { has_older_items: undefined },
    { first_item_id: undefined },
    { first_item_id: null },
  ])("validates canonical window metadata independently of global counts: %j", (override) => {
    const raw = {
      phase: "complete",
      reset: true,
      last_position: 9999,
      item_count: 10000,
      last_item_id: "last",
      stream_epoch: "epoch",
      window_start_position: 9900,
      window_item_count: 100,
      has_older_items: true,
      first_item_id: "hidden-first",
      ...override,
    };
    const parsed = parseEvent("session.sync", raw);
    if (Object.keys(override).length) expect(parsed).toBeNull();
    else
      expect(parsed).toMatchObject({
        itemCount: 10000,
        windowStartPosition: 9900,
        windowItemCount: 100,
        hasOlderItems: true,
        firstItemId: "hidden-first",
      });
  });

  it.each([
    { last_position: -2 },
    { item_count: -1 },
    { stream_epoch: null },
    { phase: "partial" },
  ])("rejects an unusable replay boundary %j", (invalid) => {
    expect(
      parseEvent("session.sync", {
        phase: "complete",
        reset: true,
        last_position: -1,
        item_count: 0,
        last_item_id: null,
        stream_epoch: "epoch",
        ...invalid,
      }),
    ).toBeNull();
  });
});
