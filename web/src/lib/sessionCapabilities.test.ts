// Modified for Triune.
import { describe, expect, it } from "vitest";
import type { ElicitationBlock } from "./blocks";

import {
  effortLevelsForFamily,
  hostSwitchActivityReason,
  SANDBOX_FORK_UNSUPPORTED,
  SANDBOX_SWITCH_HOST_UNSUPPORTED,
  sessionActionRestrictions,
  supportsEffortControl,
} from "./sessionCapabilities";

describe("host move activity", () => {
  const idle = {
    conversationId: "chat",
    loadingConversation: false,
    pendingUserMessages: [],
    queuedMessages: [],
    blocks: [],
  };
  const request: ElicitationBlock = {
    type: "elicitation",
    elicitationId: "request",
    message: "Choose coverage",
    phase: "tool_call",
    policyName: "native",
    contentPreview: "",
    requestedSchema: {},
    status: "pending",
    response: null,
    ctx: { agent: null, depth: 0, turn: 0, timestamp: 0, responseId: "turn", itemId: "request" },
  };

  it("blocks approvals and unanswered questions, including nonblocking questions", () => {
    for (const askUserQuestion of [undefined, { isBlocking: false, questions: [] }]) {
      const state = { ...idle, blocks: [{ ...request, askUserQuestion }] };
      expect(hostSwitchActivityReason("chat", state, null)).toMatch(/approvals and questions/);
    }
    expect(
      hostSwitchActivityReason(
        "chat",
        {
          ...idle,
          blocks: [
            { ...request, targetSessionId: "other" },
            { ...request, status: "responded" },
          ],
        },
        null,
      ),
    ).toBeUndefined();
  });

  it("ignores failed peer receipts but waits for unread deliveries", () => {
    const pending = { tempId: "message", content: [], sentMidTurn: true, inConversation: true };
    expect(
      hostSwitchActivityReason("chat", { ...idle, pendingUserMessages: [pending] }, null),
    ).toMatch(/read pending messages/);
    const communication = {
      kind: "peer",
      message_id: "peer",
      destination_conversation_id: "chat",
      delivery_state: "failed",
    } as const;
    expect(
      hostSwitchActivityReason(
        "chat",
        { ...idle, pendingUserMessages: [{ ...pending, communication }] },
        null,
      ),
    ).toBeUndefined();
  });
});

describe("session action restrictions", () => {
  it("recognizes the managed snapshot without access to its host record", () => {
    expect(sessionActionRestrictions({ labels: { "omnigent.host_type": "managed" } })).toEqual({
      forkDisabledReason: SANDBOX_FORK_UNSUPPORTED,
      switchHostDisabledReason: SANDBOX_SWITCH_HOST_UNSUPPORTED,
    });
  });

  it.each(["arclet"])(
    "recognizes the %s provider when the session has no synthetic label",
    (provider) => {
      expect(sessionActionRestrictions({ labels: {} }, { sandbox_provider: provider })).toEqual({
        forkDisabledReason: SANDBOX_FORK_UNSUPPORTED,
        switchHostDisabledReason: SANDBOX_SWITCH_HOST_UNSUPPORTED,
      });
    },
  );

  it("preserves forks from supported sandbox providers, including repository labels", () => {
    const result = sessionActionRestrictions(
      { labels: { "omnigent.sandbox.repo": "https://github.com/org/repo" } },
      { sandbox_provider: "modal" },
    );
    expect(result.forkDisabledReason).toBeUndefined();
    expect(result.switchHostDisabledReason).toBe(SANDBOX_SWITCH_HOST_UNSUPPORTED);
  });

  it("honors the embedded restriction even for a normally forkable provider", () => {
    expect(
      sessionActionRestrictions(
        { labels: { "omnigent.host_type": "managed" } },
        { sandbox_provider: "modal" },
      ),
    ).toEqual({
      forkDisabledReason: SANDBOX_FORK_UNSUPPORTED,
      switchHostDisabledReason: SANDBOX_SWITCH_HOST_UNSUPPORTED,
    });
  });

  it("keeps both actions available for ordinary hosts", () => {
    expect(sessionActionRestrictions({ labels: {} }, { sandbox_provider: null })).toEqual({
      forkDisabledReason: undefined,
      switchHostDisabledReason: undefined,
    });
  });
});

describe("effortLevelsForFamily", () => {
  // TRIUNE-FULL-AUDIT-321543c7441a45
  it.skip("mirrors the server ladders for each declared family", () => {
    expect(effortLevelsForFamily("anthropic")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(effortLevelsForFamily("openai")).toEqual([
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(effortLevelsForFamily("gemini")).toEqual(["low", "medium", "high"]);
    expect(effortLevelsForFamily("copilot")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(effortLevelsForFamily("pi")).toEqual([
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  // TRIUNE-FULL-AUDIT-89b5b65a1c09ff
  it.skip("offers no ladder for none, codex-native (per-model), unknown, or absent", () => {
    // codex-native's ladder comes from the model catalog, not a fixed family.
    for (const family of ["none", "codex-native", "made-up", null, undefined]) {
      expect(effortLevelsForFamily(family)).toEqual([]);
    }
  });
});

describe("supportsEffortControl with a declared effort family", () => {
  // TRIUNE-FULL-AUDIT-2b3df00a388fc0
  it.skip("shows the dial for a top-level label-less SDK session whose family has a ladder", () => {
    // WHY: claude-sdk / codex carry no wrapper label; their effort reaches the
    // executor through the session's reasoning_effort, so the family is the gate.
    expect(supportsEffortControl({ labels: {}, harness: "claude-sdk" }, "anthropic")).toBe(true);
    expect(supportsEffortControl({ labels: {}, harness: "codex" }, "openai")).toBe(true);
  });

  it("still fails closed without a family, or with one that has no ladder", () => {
    expect(supportsEffortControl({ labels: {}, harness: "claude-sdk" })).toBe(false);
    expect(supportsEffortControl({ labels: {}, harness: "claude-sdk" }, null)).toBe(false);
    expect(supportsEffortControl({ labels: {}, harness: "cursor-native" }, "none")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-089defddd5bb29
  it.skip("never gives a sub-agent child a dial, even with a ladder", () => {
    expect(
      supportsEffortControl(
        { labels: {}, harness: "claude-sdk", parentSessionId: "parent" },
        "anthropic",
      ),
    ).toBe(false);
  });

  it("leaves the native wrapper-label gate exactly as before", () => {
    expect(supportsEffortControl({ labels: { "omnigent.wrapper": "claude-code-native-ui" } })).toBe(
      true,
    );
    expect(supportsEffortControl({ labels: { "omnigent.wrapper": "cursor-native-ui" } })).toBe(
      false,
    );
    // A labelled native row ignores the family entirely.
    expect(
      supportsEffortControl({ labels: { "omnigent.wrapper": "cursor-native-ui" } }, "anthropic"),
    ).toBe(false);
    expect(supportsEffortControl(null, "anthropic")).toBe(false);
  });
});
