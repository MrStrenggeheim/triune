// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { isAcpHarnessAgent } from "@/lib/agentGrouping";
import {
  harnessUnavailableReasonOnHost,
  isMachineLoginIssue,
  isSdkHarness,
} from "@/lib/harnessSetup";
import { nativeCodingAgentForAvailableAgent } from "@/lib/nativeCodingAgents";
import type { AvailableAgent } from "./useAvailableAgents";
import type { ExecutionPreferences } from "./useExecutionDefaults";
import {
  supportsHarnessAccounts,
  useHarnessAccounts,
  type HarnessAccount,
} from "./useHarnessAccounts";
import {
  labeledHarnessAccounts,
  useHarnessIdentities,
  type HarnessIdentity,
} from "./useHarnessIdentities";
import type { Host } from "./useHosts";

export interface ComposerTarget {
  agent: AvailableAgent;
  harness: string | null;
  /** Profile on this machine. Null is the machine login; undefined follows the saved preference. */
  accountId: string | null | undefined;
  label: string;
  /** Account a configured agent is set to use. */
  detail?: string;
  group: "accounts" | "agents";
  disabledReason?: string;
  /** This machine cannot run the harness yet, so its row is listed only while selected. */
  needsSetup?: boolean;
}

interface Options {
  agents: readonly AvailableAgent[];
  host?: Host;
  profiles: boolean;
  agentDefaults?: Record<string, ExecutionPreferences>;
}

interface Inventory {
  data?: HarnessAccount[];
  isError: boolean;
}

/** Harness rows run a CLI directly. Every other row is an agent with its own settings. */
export function isHarnessTarget(agent: AvailableAgent) {
  return (
    !agent.mine &&
    !agent.sessionId &&
    agent.builtin !== false &&
    (!!nativeCodingAgentForAvailableAgent(agent) || isAcpHarnessAgent(agent))
  );
}

const ISSUES: Record<string, string> = {
  "needs-auth": "Signed out",
  "auth-probe-failed": "Sign-in not verified",
  "version-too-low": "Update required",
  "probe-failed": "Check failed",
};

function readinessIssue(harness: string | null, host?: Host) {
  const reason = harnessUnavailableReasonOnHost(harness, host);
  // An SDK can use credentials the CLI sign-in check doesn't see.
  if (!reason || (reason === "needs-auth" && isSdkHarness(harness!))) return {};
  return { issue: ISSUES[reason] ?? "Setup required", loginOnly: isMachineLoginIssue(reason) };
}

export function composerTargets(
  { agents, host, profiles, agentDefaults }: Options,
  identities: HarnessIdentity[] = [],
  codex: Inventory = { isError: false },
  claude: Inventory = { isError: false },
): ComposerTarget[] {
  const targets: ComposerTarget[] = [];
  for (const agent of agents) {
    const group = isHarnessTarget(agent) ? "accounts" : "agents";
    const defaults = group === "agents" ? agentDefaults?.[agent.id] : undefined;
    const harness =
      defaults?.harness ?? nativeCodingAgentForAvailableAgent(agent)?.harness ?? agent.harness;
    const inventory = harness === "codex-native" ? codex : claude;
    const managed = profiles && supportsHarnessAccounts(harness);
    const accounts = managed ? (inventory.data ?? []) : [];
    const { issue, loginOnly } = readinessIssue(harness, host);

    if (group === "agents") {
      const identity = identities.find((item) => item.id === defaults?.account);
      const link = identity?.profiles.find((item) => item.host_id === host?.host_id);
      const profile = accounts.find(({ id }) => id === link?.account_id);
      targets.push({
        agent,
        harness,
        group,
        accountId: identity ? link?.account_id : undefined,
        label: agent.display_name,
        detail: identity?.name,
        disabledReason:
          identity && managed && !link
            ? "Account not linked here"
            : profile?.signed_in === false
              ? "Signed out"
              : // Another profile can run this harness while the machine login is signed out.
                loginOnly && accounts.some(({ signed_in }) => signed_in !== false)
                ? undefined
                : issue,
      });
      continue;
    }

    const needsSetup = issue === "Setup required";
    const { machineName, namedAccounts } = labeledHarnessAccounts(
      accounts,
      identities,
      host?.host_id,
      harness,
    );
    targets.push({
      agent,
      harness,
      group,
      accountId: null,
      label: managed ? machineName : agent.display_name,
      disabledReason: issue,
      needsSetup,
    });
    for (const account of namedAccounts) {
      targets.push({
        agent,
        harness,
        group,
        accountId: account.id,
        label: account.name,
        disabledReason: inventory.isError
          ? "Unavailable"
          : account.signed_in === false
            ? "Signed out"
            : needsSetup
              ? issue
              : undefined,
        needsSetup,
      });
    }
  }
  return targets;
}

export function useComposerTargets(
  options: Options & { identitiesEnabled: boolean; pendingHarness?: string | null },
) {
  const { host, agents, profiles, identitiesEnabled, pendingHarness, agentDefaults } = options;
  const has = (harness: string) =>
    pendingHarness === harness ||
    agents.some(
      (agent) =>
        agentDefaults?.[agent.id]?.harness === harness ||
        nativeCodingAgentForAvailableAgent(agent)?.harness === harness,
    );
  const codex = has("codex-native");
  const claude = has("claude-native");
  const identityList = useHarnessIdentities(identitiesEnabled && (codex || claude));
  const codexAccounts = useHarnessAccounts(host?.host_id, "codex-native", profiles && codex);
  const claudeAccounts = useHarnessAccounts(host?.host_id, "claude-native", profiles && claude);
  return {
    identityList,
    codexAccounts,
    claudeAccounts,
    targets: composerTargets(options, identityList.identities, codexAccounts, claudeAccounts),
  };
}
