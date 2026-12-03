import { describe, expect, it } from "vitest";
import type { ActiveResponse } from "@/store/types";
import type { Bubble, RenderItem } from "./renderItems";
import { parentTranscriptActivity } from "./parentTranscriptActivity";

const response: ActiveResponse = { responseId: "parent", state: "streaming", error: null };
const idleWithChild = { own_status: "idle" as const, descendant_running: true };
const text: RenderItem = { kind: "text", itemId: "message", text: "Report", final: true };
const bubble = (item: RenderItem): Bubble => ({
  kind: "assistant",
  responseId: "parent",
  stableId: "message",
  lifecycle: "streaming",
  error: null,
  items: [item],
});
const tool = (name: string, args: Record<string, unknown>): RenderItem => ({
  kind: "tool",
  itemId: "call",
  state: "input-available",
  output: null,
  startedAt: null,
  duration: undefined,
  execution: {
    name,
    arguments: args,
    argsSummary: "",
    callId: "call",
    agentName: "parent",
    executedBy: "server",
    output: null,
  },
});

describe("parent transcript activity", () => {
  // TRIUNE-FULL-AUDIT-f34a4b7d189fb5
  it.skip("distinguishes responding, tool execution, a targeted wait, and an unattributed wait", () => {
    expect(
      parentTranscriptActivity(
        [bubble({ ...text, final: false })],
        response,
        "running",
        idleWithChild,
      )?.label,
    ).toBe("Responding…");
    expect(
      parentTranscriptActivity([bubble(text)], response, "running", idleWithChild)?.label,
    ).toBe("Working…");
    expect(
      parentTranscriptActivity([bubble(tool("Bash", {}))], response, "running", idleWithChild)
        ?.label,
    ).toBe("Running Bash…");
    expect(
      parentTranscriptActivity(
        [bubble(tool("wait_agent", { targets: ["child-7"] }))],
        response,
        "running",
        idleWithChild,
      )?.label,
    ).toBe("Waiting for a child agent");
    expect(
      parentTranscriptActivity([bubble(text)], response, "waiting", idleWithChild)?.label,
    ).toBe("Waiting…");
  });
  it("shows a settled parent independently of a child, until another parent response begins", () => {
    const final = [bubble({ ...text, phase: "final_answer" })];
    expect(parentTranscriptActivity(final, response, "waiting", idleWithChild)).toEqual({
      ready: true,
      label: "Parent ready · Child agent active",
    });
    expect(parentTranscriptActivity(final, response, "running", undefined)).toEqual({
      ready: true,
      label: null,
    });
    expect(
      parentTranscriptActivity(final, { ...response, responseId: "next" }, "running", idleWithChild)
        ?.label,
    ).toBe("Working…");
    expect(
      parentTranscriptActivity(
        [bubble(text)],
        { ...response, state: "completed" },
        "running",
        idleWithChild,
      )?.ready,
    ).toBe(true);
  });
});
