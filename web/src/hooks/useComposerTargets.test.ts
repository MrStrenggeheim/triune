// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { expect, it } from "vitest";
import { testAgent } from "@/test/agentFixtures";
import { composerTargetSection } from "@/components/composer/ComposerConfigSections";
import { composerTargets } from "./useComposerTargets";
import { launchPreferences } from "./useExecutionDefaults";
import type { HarnessIdentity } from "./useHarnessIdentities";
import type { Host } from "./useHosts";

const claude = testAgent("claude", "claude-native-ui", {
  display_name: "Claude Code",
  harness: "claude-native",
});
const codex = testAgent("codex", "codex-native-ui", {
  display_name: "Codex",
  harness: "codex-native",
});
const pi = testAgent("pi", "pi-native-ui", { display_name: "Pi", harness: "pi-native" });
const polly = testAgent("polly", "polly", { display_name: "Polly", harness: "claude-sdk" });
const reviewer = testAgent("reviewer", "reviewer", {
  display_name: "Reviewer",
  harness: "codex-native",
  mine: true,
});
const ready = { "claude-native": true, "codex-native": true, "claude-sdk": true };
const host = (configured: Host["configured_harnesses"] = {}): Host => ({
  host_id: "h1",
  name: "Laptop",
  owner: "owner",
  status: "online",
  configured_harnesses: { ...ready, ...configured },
});
const team: HarnessIdentity = {
  id: "team",
  name: "Team",
  harness: "codex-native",
  preferred: false,
  profiles: [{ host_id: "h1", account_id: "p1" }],
};
const accounts = (signed_in = true) => ({
  isError: false,
  data: [{ id: "p1", name: "Local", signed_in }],
});
const options = { agents: [polly, reviewer, claude, codex], host: host(), profiles: true };
const rows = (targets: ReturnType<typeof composerTargets>) =>
  targets.map(({ agent, accountId, disabledReason }) => [agent.id, accountId, disabledReason]);

it("lists every account of a harness and each agent once", () => {
  expect(rows(composerTargets(options, [team], accounts()))).toEqual([
    ["polly", undefined, undefined],
    ["reviewer", undefined, undefined],
    ["claude", null, undefined],
    ["codex", null, undefined],
    ["codex", "p1", undefined],
  ]);
});

it("explains accounts that cannot start a chat", () => {
  const signedOut = composerTargets(
    { ...options, host: host({ "codex-native": "needs-auth" }) },
    [team],
    accounts(),
  );
  expect(rows(signedOut).slice(1)).toEqual([
    // The machine login is signed out, but the agent can still use the named account.
    ["reviewer", undefined, undefined],
    ["claude", null, undefined],
    ["codex", null, "Signed out"],
    ["codex", "p1", undefined],
  ]);
  expect(rows(composerTargets(options, [team], accounts(false))).at(-1)).toEqual([
    "codex",
    "p1",
    "Signed out",
  ]);
  expect(rows(composerTargets(options, [team], { ...accounts(), isError: true })).at(-1)).toEqual([
    "codex",
    "p1",
    "Unavailable",
  ]);
});

it("lists a harness that needs setup only while it is selected", () => {
  const targets = composerTargets({
    agents: [claude, pi],
    host: host({ "pi-native": "binary-missing" }),
    profiles: false,
  });
  const listed = (selectedAgentId: string) =>
    composerTargetSection({
      targets,
      prefix: "test",
      selectedAgentId,
      selectedAccountId: null,
      onSelect: () => {},
    }).choices.map(({ data, note, checked }) => [data?.["data-agent-id"], note, checked]);
  expect(listed("claude")).toEqual([["claude", undefined, true]]);
  expect(listed("pi")).toEqual([
    ["claude", undefined, false],
    ["pi", "Setup required", true],
  ]);
});

it("does not judge an SDK agent by the CLI sign-in", () => {
  const [row] = composerTargets({
    agents: [polly],
    host: host({ "claude-sdk": "needs-auth" }),
    profiles: false,
  });
  expect(row!.disabledReason).toBeUndefined();
});

it("uses the account saved for an agent and says when this machine lacks it", () => {
  const saved = { ...options, agentDefaults: { reviewer: { account: "team" } } };
  expect(composerTargets(saved, [team], accounts())[1]).toMatchObject({
    accountId: "p1",
    detail: "Team",
    disabledReason: undefined,
  });
  expect(composerTargets(saved, [{ ...team, profiles: [] }], accounts())[1]!.disabledReason).toBe(
    "Account not linked here",
  );
});

it("resolves an agent's own defaults over General and ignores remembered values", () => {
  const defaults = {
    new_chats: {
      harness: "codex-native",
      account: "team",
      model: { last_used: true } as const,
      effort: "high",
    },
    agents: { reviewer: { effort: "low", speed: null } },
  };
  expect(launchPreferences(defaults, "reviewer", "codex-native")).toEqual({
    harness: "codex-native",
    account: "team",
    effort: "low",
    speed: null,
  });
  // General is set to Codex, so nothing of it reaches a Claude chat.
  expect(launchPreferences(defaults, "claude", "claude-native")).toEqual({});
});
