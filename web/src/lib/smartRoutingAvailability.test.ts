// Modified for Triune.
import { describe, expect, it } from "vitest";
import {
  SMART_ROUTING_ARMS,
  hostBacksHarnessWithGateway,
  smartRoutingDroppedMessage,
  smartRoutingSourceFor,
  smartRoutingUnavailableReason,
} from "./smartRoutingAvailability";

describe("smartRoutingUnavailableReason", () => {
  // TRIUNE-FULL-AUDIT-781cc47aa63517
  it.skip("is null when routing is on, both wrappers exist, and both arms are ready", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: true,
        wrappersRegistered: true,
        unreadyHarnesses: [],
      }),
    ).toBeNull();
  });

  // Most-fundamental cause wins: with routing off, the host's CLIs are moot.
  // TRIUNE-FULL-AUDIT-539742968526b9
  it.skip("reports routing being off ahead of the host's readiness", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: false,
        wrappersRegistered: false,
        unreadyHarnesses: ["codex-native"],
      }),
    ).toEqual({ kind: "routing-disabled" });
  });

  // TRIUNE-FULL-AUDIT-97c2adab07a420
  it.skip("reports missing wrappers ahead of the host's readiness", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: true,
        wrappersRegistered: false,
        unreadyHarnesses: ["codex-native"],
      }),
    ).toEqual({ kind: "wrappers-missing" });
  });

  // TRIUNE-FULL-AUDIT-4cb1c767d64c12
  it.skip("names the arms that aren't ready", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: true,
        wrappersRegistered: true,
        unreadyHarnesses: SMART_ROUTING_ARMS,
      }),
    ).toEqual({ kind: "harnesses-unready", harnesses: ["claude-native", "codex-native"] });
  });

  // TRIUNE-FULL-AUDIT-5ce425cd03ffd3
  it.skip("names the arms the host doesn't back with the gateway", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: true,
        wrappersRegistered: true,
        unreadyHarnesses: [],
        notGatewayBackedHarnesses: ["codex-native"],
      }),
    ).toEqual({ kind: "not-gateway-backed", harnesses: ["codex-native"] });
  });

  // Picking the harness is the external router's job. A deployment whose only
  // source is the built-in judge keeps per-harness routing and loses this row,
  // and it says so rather than blaming the host.
  // TRIUNE-FULL-AUDIT-3a630853a8d2a8
  it.skip("reports the missing external router, gateway backing notwithstanding", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: true,
        wrappersRegistered: true,
        unreadyHarnesses: [],
        notGatewayBackedHarnesses: [],
        externalRoutingAvailable: false,
      }),
    ).toEqual({ kind: "external-router-required" });
  });

  // Omitting the field keeps the pre-source answer (an older server that only
  // reports `smart_routing_enabled` must lose nothing); only an explicit false
  // takes the row away.
  // TRIUNE-FULL-AUDIT-5d8c60bdc842a2
  it.skip.each([
    [undefined, null],
    [true, null],
    [false, { kind: "external-router-required" }],
  ] as const)("externalRoutingAvailable %s yields %j", (externalRoutingAvailable, expected) => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: true,
        wrappersRegistered: true,
        unreadyHarnesses: [],
        ...(externalRoutingAvailable === undefined ? {} : { externalRoutingAvailable }),
      }),
    ).toEqual(expected);
  });

  // Routing being off is the more fundamental cause, so it still wins.
  // TRIUNE-FULL-AUDIT-04217b20383c99
  it.skip("reports routing being off ahead of the missing external router", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: false,
        wrappersRegistered: true,
        unreadyHarnesses: [],
        externalRoutingAvailable: false,
      }),
    ).toEqual({ kind: "routing-disabled" });
  });

  // ...and the missing router outranks anything about the host: no external
  // router means no fully-auto row however well the machine is set up.
  // TRIUNE-FULL-AUDIT-03e7b44ee8ab59
  it.skip.each([
    [
      "a wrapper agent is missing",
      { routingEnabled: true, wrappersRegistered: false, unreadyHarnesses: [] },
    ],
    [
      "an arm isn't ready",
      { routingEnabled: true, wrappersRegistered: true, unreadyHarnesses: ["claude-native"] },
    ],
  ] as const)("reports the missing external router ahead of %s", (_case, inputs) => {
    expect(
      smartRoutingUnavailableReason({
        ...inputs,
        notGatewayBackedHarnesses: ["codex-native"],
        externalRoutingAvailable: false,
      }),
    ).toEqual({ kind: "external-router-required" });
  });

  // The built-in judge does not cover an off-gateway arm here — it can't pick
  // the harness — so the gateway cause stands even with the judge configured.
  // TRIUNE-FULL-AUDIT-17493df600de19
  it.skip("still reports an off-gateway arm with the external router present", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: true,
        wrappersRegistered: true,
        unreadyHarnesses: [],
        notGatewayBackedHarnesses: SMART_ROUTING_ARMS,
        externalRoutingAvailable: true,
      }),
    ).toEqual({ kind: "not-gateway-backed", harnesses: ["claude-native", "codex-native"] });
  });

  // An arm that isn't installed can't have an inference config to judge, so
  // "set up the CLI" is the actionable line.
  // TRIUNE-FULL-AUDIT-c1604a73060433
  it.skip("reports an unready arm ahead of a non-gateway-backed one", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: true,
        wrappersRegistered: true,
        unreadyHarnesses: ["claude-native"],
        notGatewayBackedHarnesses: ["codex-native"],
      }),
    ).toEqual({ kind: "harnesses-unready", harnesses: ["claude-native"] });
  });

  // TRIUNE-FULL-AUDIT-fa048b7eac1b11
  it.skip("reports routing being off ahead of the gateway backing", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: false,
        wrappersRegistered: true,
        unreadyHarnesses: [],
        notGatewayBackedHarnesses: SMART_ROUTING_ARMS,
      }),
    ).toEqual({ kind: "routing-disabled" });
  });

  // TRIUNE-FULL-AUDIT-aba704e11d9779
  it.skip("is null when the gateway list is empty or omitted", () => {
    const inputs = { routingEnabled: true, wrappersRegistered: true, unreadyHarnesses: [] };
    expect(smartRoutingUnavailableReason({ ...inputs, notGatewayBackedHarnesses: [] })).toBeNull();
    expect(smartRoutingUnavailableReason(inputs)).toBeNull();
  });
});

describe("smartRoutingSourceFor", () => {
  // The full truth table of the three booleans. The external AI-Gateway router
  // wins whenever it can answer (the family is on the gateway); the built-in
  // judge is the fallback and needs no gateway backing at all.
  // TRIUNE-FULL-AUDIT-b6a6e218317307
  it.skip.each([
    [true, true, true, "databricks-aigw"],
    [true, false, true, "databricks-aigw"],
    [true, true, false, "oss-llm"],
    [true, false, false, null],
    [false, true, true, "oss-llm"],
    [false, true, false, "oss-llm"],
    [false, false, true, null],
    [false, false, false, null],
  ] as const)(
    "external %s + oss %s + gatewayBacked %s routes via %s",
    (externalConfigured, ossConfigured, gatewayBacked, expected) => {
      expect(smartRoutingSourceFor({ externalConfigured, ossConfigured, gatewayBacked })).toBe(
        expected,
      );
    },
  );
});

describe("hostBacksHarnessWithGateway", () => {
  const hostWith = (gateway: Record<string, boolean> | null | undefined) => ({
    gateway_inference: gateway,
  });

  // TRIUNE-FULL-AUDIT-3ad0420d3f4289
  it.skip("withholds only on an explicit false", () => {
    const testHost = hostWith({ "claude-native": true, "codex-native": false });
    expect(hostBacksHarnessWithGateway(testHost, "claude-native")).toBe(true);
    expect(hostBacksHarnessWithGateway(testHost, "codex-native")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-8f5079805dfee3
  it.skip("reads unknown as backed", () => {
    // Older host / server (no map), a spelling the host didn't report, and a
    // sandbox with no host row at all.
    expect(hostBacksHarnessWithGateway(hostWith(null), "codex-native")).toBe(true);
    expect(hostBacksHarnessWithGateway(hostWith(undefined), "codex-native")).toBe(true);
    expect(hostBacksHarnessWithGateway({}, "codex-native")).toBe(true);
    expect(hostBacksHarnessWithGateway(hostWith({ codex: false }), "codex-native")).toBe(true);
    expect(hostBacksHarnessWithGateway(undefined, "codex-native")).toBe(true);
    expect(hostBacksHarnessWithGateway(null, "codex-native")).toBe(true);
  });
});

describe("smartRoutingDroppedMessage", () => {
  const context = { hostName: "machine-2", fallbackAgentName: "Claude Code" };

  // TRIUNE-FULL-AUDIT-2cb4dc64fefd40
  it.skip("blames the server flag, not the host, when routing is off", () => {
    const message = smartRoutingDroppedMessage({ kind: "routing-disabled" }, context);
    expect(message).toBe("Smart Routing is turned off on this server — switched to Claude Code.");
    expect(message).not.toContain("machine-2");
  });

  // Judge-only: blame the server's router set, not the host — the machine is
  // fine, and "set up your CLI" would send the user down the wrong path.
  // TRIUNE-FULL-AUDIT-bdeba8aaf61f6a
  it.skip("blames the server's router set when only the built-in judge is configured", () => {
    const message = smartRoutingDroppedMessage({ kind: "external-router-required" }, context);
    expect(message).toBe(
      "Smart Routing across harnesses needs the workspace Unity Gateway router on this server — switched to Claude Code.",
    );
    expect(message).not.toContain("machine-2");
  });

  // TRIUNE-FULL-AUDIT-3ccfb3d2eee24b
  it.skip("blames registration when a wrapper agent is missing", () => {
    expect(smartRoutingDroppedMessage({ kind: "wrappers-missing" }, context)).toBe(
      "Smart Routing needs the Claude Code and Codex agents registered on this server — switched to Claude Code.",
    );
  });

  // TRIUNE-FULL-AUDIT-b824c5fdd242ac
  it.skip("names only the arm that isn't ready on the host", () => {
    expect(
      smartRoutingDroppedMessage(
        { kind: "harnesses-unready", harnesses: ["codex-native"] },
        context,
      ),
    ).toBe("Smart Routing needs Codex ready on machine-2 — switched to Claude Code.");
  });

  // TRIUNE-FULL-AUDIT-5b2c7bcb4eb335
  it.skip("names both arms when both are missing", () => {
    expect(
      smartRoutingDroppedMessage(
        { kind: "harnesses-unready", harnesses: ["claude-native", "codex-native"] },
        context,
      ),
    ).toBe(
      "Smart Routing needs Claude Code and Codex ready on machine-2 — switched to Claude Code.",
    );
  });

  // TRIUNE-FULL-AUDIT-d6835334d85106
  it.skip("names the arm that isn't on the workspace Unity Gateway", () => {
    expect(
      smartRoutingDroppedMessage(
        { kind: "not-gateway-backed", harnesses: ["codex-native"] },
        context,
      ),
    ).toBe(
      "Smart Routing needs Codex running on the workspace Unity Gateway on machine-2 — switched to Claude Code.",
    );
  });

  // TRIUNE-FULL-AUDIT-927d1d8e022dd7
  it.skip("names both arms when neither is on the workspace Unity Gateway", () => {
    expect(
      smartRoutingDroppedMessage(
        { kind: "not-gateway-backed", harnesses: ["claude-native", "codex-native"] },
        context,
      ),
    ).toBe(
      "Smart Routing needs Claude Code and Codex running on the workspace Unity Gateway on machine-2 — switched to Claude Code.",
    );
  });

  // TRIUNE-FULL-AUDIT-e2270d6b960079
  it.skip("drops the host clause for a sandbox and falls back on the agent name", () => {
    expect(
      smartRoutingDroppedMessage({ kind: "harnesses-unready", harnesses: ["codex-native"] }),
    ).toBe("Smart Routing needs Codex ready — switched to the default agent.");
  });
});
