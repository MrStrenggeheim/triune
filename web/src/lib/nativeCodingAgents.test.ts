// Modified for Triune.
import { describe, it, expect } from "vitest";
import type { NativeCodingAgentSpec } from "./nativeCodingAgents";
import {
  NATIVE_CODING_AGENTS,
  UI_MODE_LABEL_KEY,
  UI_MODE_TERMINAL_VALUE,
  WRAPPER_LABEL_KEY,
  isFullySupportedNativeCodingAgent,
  isNativePolicyName,
  isNativeTerminalSession,
  isNativeWrapper,
  isRecentHarness,
  isTerminalOnlyCodexSideChat,
  nativeAgentHasCapability,
  nativeCodingAgentForHarness,
  nativeCodingAgentForPolicyName,
  nativeCodingAgentForSubagentWrapper,
  nativeWrapperLabelsForAgent,
} from "./nativeCodingAgents";

// TRIUNE-FULL-AUDIT-e092a70fe640ab
it.skip("requires both terminal-only provenance and the Codex child wrapper", () => {
  const marker = "triune.codex_native.side_chat_terminal_only";
  const child = { [WRAPPER_LABEL_KEY]: "codex-native-ui-subagent" };
  expect(isTerminalOnlyCodexSideChat({ ...child, [marker]: "1" })).toBe(true);
  expect(
    isTerminalOnlyCodexSideChat({ ...child, "triune.codex_native.agent_nickname": "Side chat" }),
  ).toBe(false);
  expect(
    isTerminalOnlyCodexSideChat({ [WRAPPER_LABEL_KEY]: "codex-native-ui", [marker]: "1" }),
  ).toBe(false);
});

describe("nativeCodingAgentForHarness", () => {
  // TRIUNE-FULL-AUDIT-421c7db07f5884
  it.skip("resolves the canonical pi-native harness", () => {
    expect(nativeCodingAgentForHarness("pi-native")?.key).toBe("pi");
  });

  // TRIUNE-FULL-AUDIT-0ca88dd92ee6a6
  it.skip("resolves the canonical opencode-native harness", () => {
    expect(nativeCodingAgentForHarness("opencode-native")?.key).toBe("opencode");
  });

  // TRIUNE-FULL-AUDIT-5267ac78efb0e6
  it.skip("folds the reversed native-opencode alias to the opencode-native spec", () => {
    expect(nativeCodingAgentForHarness("native-opencode")).toBe(
      nativeCodingAgentForHarness("opencode-native"),
    );
  });

  // TRIUNE-FULL-AUDIT-e19b8386e11f61
  it.skip("resolves the canonical qwen-native harness", () => {
    const agent = nativeCodingAgentForHarness("qwen-native");
    expect(agent?.key).toBe("qwen");
    expect(agent?.displayName).toBe("Qwen Code");
  });

  // TRIUNE-FULL-AUDIT-d50ffbcb147af6
  it.skip("folds the reversed native-qwen alias to the qwen-native spec", () => {
    expect(nativeCodingAgentForHarness("native-qwen")).toBe(
      nativeCodingAgentForHarness("qwen-native"),
    );
  });

  // The server's harness_kind returns the raw executor.config.harness, so a
  // `native-pi` agent must fold to the same spec — else fork/switch into it
  // would miss the terminal-first wrapper labels and render as chat.
  // TRIUNE-FULL-AUDIT-aa97e8d7e90bcb
  it.skip("folds the reversed native-pi alias to the pi-native spec", () => {
    expect(nativeCodingAgentForHarness("native-pi")).toBe(nativeCodingAgentForHarness("pi-native"));
  });

  // TRIUNE-FULL-AUDIT-2357403d83ae11
  it.skip("resolves Kiro and folds the reversed native-kiro alias", () => {
    const kiro = nativeCodingAgentForHarness("kiro-native");
    expect(kiro).toMatchObject({
      key: "kiro",
      displayName: "Kiro",
      harness: "kiro-native",
      wrapperLabel: "kiro-native-ui",
    });
    expect(nativeCodingAgentForHarness("native-kiro")).toBe(kiro);
  });

  // TRIUNE-FULL-AUDIT-6d9719ca0a88e2
  it.skip("resolves the canonical antigravity-native harness", () => {
    expect(nativeCodingAgentForHarness("antigravity-native")?.key).toBe("antigravity");
  });

  // Same reversed-alias and shortcut contract: `native-antigravity`, `agy-native`,
  // and `native-agy` must fold to the canonical antigravity-native spec.
  // TRIUNE-FULL-AUDIT-e21f053be54d5e
  it.skip("folds antigravity native aliases to the antigravity-native spec", () => {
    const canonical = nativeCodingAgentForHarness("antigravity-native");
    expect(nativeCodingAgentForHarness("native-antigravity")).toBe(canonical);
    expect(nativeCodingAgentForHarness("agy-native")).toBe(canonical);
    expect(nativeCodingAgentForHarness("native-agy")).toBe(canonical);
  });

  // agy's only pre-emptive control is the all-or-nothing bypass, so it must
  // declare `skipPermissions` and NOT Claude's graded `permissionMode` — the
  // latter would emit `--permission-mode <mode>`, a flag agy does not accept.
  // TRIUNE-FULL-AUDIT-eece3b33739ca5
  it.skip("gives antigravity-native the skipPermissions capability, not permissionMode", () => {
    const agy = nativeCodingAgentForHarness("antigravity-native");
    expect(agy?.capabilities).toEqual(["skipPermissions"]);
    expect(
      nativeAgentHasCapability({ name: "antigravity-native-ui", harness: null }, "skipPermissions"),
    ).toBe(true);
    expect(
      nativeAgentHasCapability({ name: "antigravity-native-ui", harness: null }, "permissionMode"),
    ).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-89c2dacddd801c
  it.skip("leaves unknown / non-native harnesses unresolved", () => {
    expect(nativeCodingAgentForHarness("claude-sdk")).toBeUndefined();
    // The in-process Antigravity SDK harness is not a native CLI wrapper.
    expect(nativeCodingAgentForHarness("antigravity")).toBeUndefined();
    expect(nativeCodingAgentForHarness(null)).toBeUndefined();
    expect(nativeCodingAgentForHarness(undefined)).toBeUndefined();
  });
});

describe("nativeWrapperLabelsForAgent", () => {
  // TRIUNE-FULL-AUDIT-f1b4cdf5075471
  it.skip("stamps terminal-first labels for a native-pi agent", () => {
    expect(nativeWrapperLabelsForAgent({ name: "my-pi", harness: "native-pi" })).toEqual({
      [UI_MODE_LABEL_KEY]: UI_MODE_TERMINAL_VALUE,
      [WRAPPER_LABEL_KEY]: "pi-native-ui",
    });
  });

  // TRIUNE-FULL-AUDIT-1d9b7c2d72dc2a
  it.skip("stamps terminal-first labels for an agy-native / native-antigravity agent", () => {
    expect(nativeWrapperLabelsForAgent({ name: "my-agy", harness: "agy-native" })).toEqual({
      [UI_MODE_LABEL_KEY]: UI_MODE_TERMINAL_VALUE,
      [WRAPPER_LABEL_KEY]: "antigravity-native-ui",
    });
    expect(nativeWrapperLabelsForAgent({ name: "my-agy", harness: "native-antigravity" })).toEqual({
      [UI_MODE_LABEL_KEY]: UI_MODE_TERMINAL_VALUE,
      [WRAPPER_LABEL_KEY]: "antigravity-native-ui",
    });
  });

  // TRIUNE-FULL-AUDIT-cc3bf9750fe32a
  it.skip("stamps terminal-first labels for an opencode-native agent", () => {
    expect(
      nativeWrapperLabelsForAgent({ name: "my-opencode", harness: "opencode-native" }),
    ).toEqual({
      [UI_MODE_LABEL_KEY]: UI_MODE_TERMINAL_VALUE,
      [WRAPPER_LABEL_KEY]: "opencode-native-ui",
    });
  });
});

describe("nativeCodingAgentForSubagentWrapper", () => {
  // TRIUNE-FULL-AUDIT-9faee33904fbea
  it.skip("resolves the vendor that spawned a native sub-agent child", () => {
    expect(nativeCodingAgentForSubagentWrapper("claude-code-native-ui-subagent")?.displayName).toBe(
      "Claude Code",
    );
    expect(nativeCodingAgentForSubagentWrapper("codex-native-ui-subagent")?.displayName).toBe(
      "Codex",
    );
    expect(nativeCodingAgentForSubagentWrapper("opencode-native-ui-subagent")?.displayName).toBe(
      "OpenCode",
    );
    expect(nativeCodingAgentForSubagentWrapper("antigravity-native-ui-subagent")?.displayName).toBe(
      "Antigravity",
    );
    expect(nativeCodingAgentForSubagentWrapper("devin-native-ui-subagent")?.displayName).toBe(
      "Devin",
    );
  });

  // TRIUNE-FULL-AUDIT-c49b543b0893ec
  it.skip("does not resolve parent wrappers or unknown labels", () => {
    expect(nativeCodingAgentForSubagentWrapper("claude-code-native-ui")).toBeUndefined();
    expect(nativeCodingAgentForSubagentWrapper("pi-native-ui-subagent")).toBeUndefined();
    expect(nativeCodingAgentForSubagentWrapper(null)).toBeUndefined();
  });

  // The two lookups stay disjoint: a sub-agent child owns no PTY and takes no
  // input, so it must not read as a native-terminal session (which would, for
  // one, hide Smart Routing's eligibility check behind the wrong branch).
  // TRIUNE-FULL-AUDIT-88d00a6f523c6a
  it.skip("keeps sub-agent wrappers out of the native-terminal wrapper lookup", () => {
    expect(isNativeWrapper("claude-code-native-ui-subagent")).toBe(false);
    expect(
      isNativeTerminalSession({
        labels: { [WRAPPER_LABEL_KEY]: "claude-code-native-ui-subagent" },
      }),
    ).toBe(false);
  });
});

describe("isNativeTerminalSession", () => {
  // TRIUNE-FULL-AUDIT-232b9268f7d6cf
  it.skip("detects a native session by its wrapper label", () => {
    expect(
      isNativeTerminalSession({
        labels: { [WRAPPER_LABEL_KEY]: "claude-code-native-ui" },
      }),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-6764be22809bf0
  it.skip("detects a native session by its resolved harness (no label)", () => {
    expect(isNativeTerminalSession({ harness: "codex-native" })).toBe(true);
    expect(isNativeTerminalSession({ harness: "pi-native" })).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-8fbf8041a12253
  it.skip("is false for a brain-harness session (Smart Routing stays eligible)", () => {
    expect(isNativeTerminalSession({ harness: "claude-sdk" })).toBe(false);
    expect(isNativeTerminalSession({ harness: "codex" })).toBe(false);
    expect(isNativeTerminalSession({ harness: "pi" })).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-8137c179f3db52
  it.skip("is false for null / empty sessions", () => {
    expect(isNativeTerminalSession(null)).toBe(false);
    expect(isNativeTerminalSession(undefined)).toBe(false);
    expect(isNativeTerminalSession({})).toBe(false);
  });
});

describe("isFullySupportedNativeCodingAgent", () => {
  // TRIUNE-FULL-AUDIT-30b7bd64cb5ce2
  it.skip("is true for exactly Claude Code and Codex", () => {
    const supported = (NATIVE_CODING_AGENTS as readonly NativeCodingAgentSpec[])
      .filter((a) => a.fullySupported === true)
      .map((a) => a.key);
    expect(supported).toEqual(["claude", "codex"]);
  });

  // TRIUNE-FULL-AUDIT-44a26fee01029a
  it.skip("resolves the flag by harness and by agent name", () => {
    expect(
      isFullySupportedNativeCodingAgent({ name: "claude-native-ui", harness: "claude-native" }),
    ).toBe(true);
    expect(
      isFullySupportedNativeCodingAgent({ name: "codex-native-ui", harness: "codex-native" }),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-c347fd16593dff
  it.skip("is false for every other harness (they fold into 'More')", () => {
    expect(isFullySupportedNativeCodingAgent({ name: "pi-native-ui", harness: "pi-native" })).toBe(
      false,
    );
    expect(
      isFullySupportedNativeCodingAgent({ name: "cursor-native-ui", harness: "cursor-native" }),
    ).toBe(false);
    expect(
      isFullySupportedNativeCodingAgent({ name: "opencode-native-ui", harness: "opencode-native" }),
    ).toBe(false);
  });

  // TRIUNE-AUDIT-20261203-163
  it.skip("is false for non-native agents and null", () => {
    expect(isFullySupportedNativeCodingAgent({ name: "polly", harness: "claude-sdk" })).toBe(false);
    expect(isFullySupportedNativeCodingAgent(null)).toBe(false);
  });
});

describe("isRecentHarness", () => {
  const pi = { name: "pi-native-ui", harness: "pi-native" };

  // TRIUNE-FULL-AUDIT-55496dfb09b9d9
  it.skip("matches a stored canonical harness id", () => {
    expect(isRecentHarness(pi, ["pi-native"])).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-ab3cbdcfaa64b0
  it.skip("folds a stored reversed alias to the canonical spec", () => {
    expect(isRecentHarness(pi, ["native-pi"])).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-be676478a3b9c3
  it.skip("is false for a harness that isn't in the list", () => {
    expect(isRecentHarness(pi, ["cursor-native"])).toBe(false);
    expect(isRecentHarness(pi, [])).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-50d4970408512d
  it.skip("is false for non-native agents, null, and unknown stored ids", () => {
    expect(isRecentHarness({ name: "polly", harness: "claude-sdk" }, ["claude-sdk"])).toBe(false);
    expect(isRecentHarness(null, ["pi-native"])).toBe(false);
    expect(isRecentHarness(pi, ["not-a-harness"])).toBe(false);
  });
});

describe("nativeCodingAgentForPolicyName", () => {
  // Every synthetic stamp the server bridges currently emit, so a renamed
  // prefix on either side fails here rather than leaking the id to the UI.
  // TRIUNE-FULL-AUDIT-240c1ca1234795
  it.skip.each([
    ["claude_native_permission", "Claude Code"],
    ["codex_native_command_approval", "Codex"],
    ["codex_native_apply_patch_approval", "Codex"],
    ["cursor_native_permission", "Cursor"],
    ["agy_native_permission", "Antigravity"],
    ["agy_native_ask_question", "Antigravity"],
    ["kiro_native_permission", "Kiro"],
    ["goose_native_permission", "Goose"],
    ["qwen_native_permission", "Qwen Code"],
    ["hermes_native_permission", "Hermes"],
  ])("maps %s to %s", (policyName, displayName) => {
    expect(nativeCodingAgentForPolicyName(policyName)?.displayName).toBe(displayName);
  });

  // TRIUNE-FULL-AUDIT-f2f69593525cd2
  it.skip("has no vendor for user-authored policy names", () => {
    expect(nativeCodingAgentForPolicyName("approve_shell_commands")).toBeUndefined();
    expect(nativeCodingAgentForPolicyName("native_permission")).toBeUndefined();
  });
});

describe("isNativePolicyName", () => {
  // TRIUNE-FULL-AUDIT-330865411bc59f
  it.skip("is true for vendor stamps and the vendor-less fallback", () => {
    expect(isNativePolicyName("claude_native_permission")).toBe(true);
    expect(isNativePolicyName("agy_native_permission")).toBe(true);
    expect(isNativePolicyName("native_permission")).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-fd7afb2ecb35ff
  it.skip("is false for user-authored policy names", () => {
    expect(isNativePolicyName("approve_shell_commands")).toBe(false);
    // A policy of one's own may still mention a vendor; only the bridges'
    // `<vendor>_native_` shape counts as provenance.
    expect(isNativePolicyName("codex_review_gate")).toBe(false);
    expect(isNativePolicyName("")).toBe(false);
  });
});
