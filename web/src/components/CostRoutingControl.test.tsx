// Modified for Triune.
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTO_HARNESS_LABEL_KEY,
  isCostRoutingSession,
  isSubagentRoutingSession,
  shortModelName,
} from "./CostRoutingControl";

afterEach(cleanup);

describe("isCostRoutingSession", () => {
  // TRIUNE-FULL-AUDIT-7b50133826574e
  it.skip("matches any top-level session with an agent name", () => {
    expect(isCostRoutingSession({ agentName: "polly", parentSessionId: null })).toBe(true);
    expect(isCostRoutingSession({ agentName: "debby", parentSessionId: null })).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-c42c50b03f7a05
  it.skip("rejects a child session", () => {
    expect(isCostRoutingSession({ agentName: "polly", parentSessionId: "conv_parent987" })).toBe(
      false,
    );
  });

  // TRIUNE-FULL-AUDIT-d48b4390a1a263
  it.skip("rejects a session with no agent name", () => {
    expect(isCostRoutingSession({ agentName: null, parentSessionId: null })).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-238a22448b0e34
  it.skip("rejects a missing session", () => {
    expect(isCostRoutingSession(null)).toBe(false);
    expect(isCostRoutingSession(undefined)).toBe(false);
  });
});

describe("isSubagentRoutingSession", () => {
  const top = { agentName: "claude-native-ui", parentSessionId: null };

  // TRIUNE-FULL-AUDIT-74c11bccd113ec
  it.skip("matches a Smart Routing session of either family, pinned or auto", () => {
    // Pinned Smart Routing on either family: the launch starts the
    // spawn-routing endpoint, and on codex that advertisement is what turns on
    // the generated hooks.json gate and the routed-spawn pre-approvals.
    for (const harness of ["claude-native", "codex-native"]) {
      expect(isSubagentRoutingSession({ ...top, harness, costControlModeOverride: "on" })).toBe(
        true,
      );
    }
    // Auto-harness may land on either family, and both install the apparatus.
    expect(isSubagentRoutingSession({ ...top, harness: "auto" })).toBe(true);
    for (const harness of ["claude-native", "codex-native"]) {
      expect(
        isSubagentRoutingSession({
          ...top,
          harness,
          labels: { [AUTO_HARNESS_LABEL_KEY]: "1" },
        }),
      ).toBe(true);
    }
  });

  // TRIUNE-FULL-AUDIT-433491f2d7c8c4
  it.skip("rejects a plain native session, where nothing would read the switch", () => {
    // No Smart Routing at create means no endpoint, no spawn gate and no
    // pre-approvals, so flipping the switch afterwards would change nothing.
    for (const harness of ["claude-native", "codex-native"]) {
      expect(isSubagentRoutingSession({ ...top, harness })).toBe(false);
      expect(isSubagentRoutingSession({ ...top, harness, costControlModeOverride: "off" })).toBe(
        false,
      );
    }
  });

  // TRIUNE-FULL-AUDIT-7773afe2d6c2fb
  it.skip("matches non-native sessions whatever their harness (spawns go through create)", () => {
    // An SDK/bundle agent spawns children through the session-create path, which
    // routes off this switch regardless of the harness the parent runs.
    expect(isSubagentRoutingSession({ ...top, harness: "pi" })).toBe(true);
    // Codex-family but not native, and unrouted: its children still route off
    // this switch, because they are created rather than spawned in-harness.
    expect(isSubagentRoutingSession({ ...top, harness: "codex" })).toBe(true);
    expect(isSubagentRoutingSession({ ...top, harness: "openai-agents" })).toBe(true);
    expect(isSubagentRoutingSession({ ...top, harness: "not-a-real-harness" })).toBe(true);
    expect(isSubagentRoutingSession({ ...top, harness: null })).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-4a1847b31a492d
  it.skip("rejects native wrappers with no native-subagent router", () => {
    // Native terminal CLIs spawn in-harness through the hook, which only
    // Claude/Codex implement — the knob would be inert elsewhere.
    expect(isSubagentRoutingSession({ ...top, harness: "cursor-native" })).toBe(false);
    expect(isSubagentRoutingSession({ ...top, harness: "pi-native" })).toBe(false);
    expect(
      isSubagentRoutingSession({
        ...top,
        harness: "pi",
        labels: { "triune.wrapper": "cursor-native-ui" },
      }),
    ).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-82d73e5f8b1a6a
  it.skip("rejects a child session even on a routable harness", () => {
    expect(
      isSubagentRoutingSession({
        agentName: "claude-native-ui",
        parentSessionId: "conv_parent987",
        harness: "claude-native",
        costControlModeOverride: "on",
      }),
    ).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-dd49f045315a66
  it.skip("rejects a missing session", () => {
    expect(isSubagentRoutingSession(null)).toBe(false);
    expect(isSubagentRoutingSession(undefined)).toBe(false);
  });
});

describe("shortModelName", () => {
  // TRIUNE-FULL-AUDIT-e011d5e11222fb
  it.skip("collapses Claude ids to their family token", () => {
    expect(shortModelName("databricks-claude-haiku-4-5")).toBe("haiku");
    expect(shortModelName("databricks-claude-sonnet-4-6")).toBe("sonnet");
    expect(shortModelName("claude-opus-4-7")).toBe("opus");
  });

  // TRIUNE-FULL-AUDIT-a6de2ee9918d00
  it.skip("strips the databricks- prefix from non-Claude ids", () => {
    expect(shortModelName("databricks-gpt-5-4-mini")).toBe("gpt-5-4-mini");
  });

  // TRIUNE-FULL-AUDIT-5ce2f1a090d16f
  it.skip("passes unrecognized ids through unchanged (fallback to the id)", () => {
    expect(shortModelName("gpt-5.4")).toBe("gpt-5.4");
  });
});
