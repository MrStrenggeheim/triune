// Modified for Triune.
import { describe, expect, it } from "vitest";
import {
  SMART_ROUTING_ARMS,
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

  // TRIUNE-FULL-AUDIT-3a630853a8d2a8
  it.skip("reports the missing external router", () => {
    expect(
      smartRoutingUnavailableReason({
        routingEnabled: true,
        wrappersRegistered: true,
        unreadyHarnesses: [],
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
        externalRoutingAvailable: false,
      }),
    ).toEqual({ kind: "external-router-required" });
  });
});

describe("smartRoutingSourceFor", () => {
  it("prefers an explicit router while keeping a judge-only deployment usable", () => {
    expect(smartRoutingSourceFor({ externalConfigured: true, ossConfigured: true })).toBe(
      "external",
    );
    expect(smartRoutingSourceFor({ externalConfigured: false, ossConfigured: true })).toBe(
      "oss-llm",
    );
    expect(smartRoutingSourceFor({ externalConfigured: false, ossConfigured: false })).toBeNull();
  });
  // TRIUNE-FULL-AUDIT-b6a6e218317307
  it.skip.each([
    [true, true, "external"],
    [true, false, "external"],
    [false, true, "oss-llm"],
    [false, false, null],
  ] as const)(
    "external %s + oss %s routes via %s",
    (externalConfigured, ossConfigured, expected) => {
      expect(smartRoutingSourceFor({ externalConfigured, ossConfigured })).toBe(expected);
    },
  );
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
      "Smart Routing across harnesses needs an external router on this server — switched to Claude Code.",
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

  // TRIUNE-FULL-AUDIT-e2270d6b960079
  it.skip("drops the host clause for a sandbox and falls back on the agent name", () => {
    expect(
      smartRoutingDroppedMessage({ kind: "harnesses-unready", harnesses: ["codex-native"] }),
    ).toBe("Smart Routing needs Codex ready — switched to the default agent.");
  });
});
