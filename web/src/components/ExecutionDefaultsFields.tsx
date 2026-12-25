// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useState } from "react";
import { ComposerAgentIcon } from "@/components/ComposerAgentIcon";
import { nativeEffortOptions } from "@/components/HarnessConfigControls";
import {
  ComposerConfigSections,
  composerTargetSection,
  type ComposerConfigChoice,
} from "@/components/composer/ComposerConfigSections";
import { ComposerPermissionPicker } from "@/components/composer/ComposerControls";
import { HarnessPicker } from "@/components/composer/HarnessPicker";
import { Input } from "@/components/ui/input";
import { useAvailableAgents, type AvailableAgent } from "@/hooks/useAvailableAgents";
import {
  isHarnessTarget,
  useComposerTargets,
  type ComposerTarget,
} from "@/hooks/useComposerTargets";
import {
  isLastUsed,
  type ExecutionPreferences,
  type GeneralExecutionPreferences,
} from "@/hooks/useExecutionDefaults";
import { useHostModelOptions, type Host } from "@/hooks/useHosts";
import { selectableSessionAgents } from "@/lib/agentGrouping";
import { CLAUDE_NATIVE_MODELS } from "@/lib/claudeNativeModels";
import {
  nativeModelLabel,
  nativeModelTooltip,
  normalizeEffortLabel,
} from "@/lib/composerModelLabel";
import { nativeCodingAgentForAvailableAgent } from "@/lib/nativeCodingAgents";
import { launchPermissionModes } from "@/lib/nativeHarnessModes";
import type { NativeModelOption } from "@/lib/types";

type Field = keyof ExecutionPreferences;
type Preferences = GeneralExecutionPreferences;
type ConcreteField = "model" | "effort" | "speed" | "approval";
const lastUsed = { last_used: true } as const;
const SOURCE = "__source__";
const RESET = "__reset__";

type Props = {
  inherited?: Preferences;
  host?: Host;
  agents?: readonly AvailableAgent[];
  disabled?: boolean;
  /** Runs in a managed sandbox, which has no personal accounts or speed setting. */
  managed?: boolean;
  /** Shown when neither an agent nor a harness is known. */
  placeholder?: string;
  onOpenChange?: (open: boolean) => void;
} & (
  | {
      /** New-chat defaults. An unset field follows the last used choice. */
      general: true;
      value: Preferences;
      onChange: (next: Preferences) => void;
      agentId?: undefined;
      agentDefaults?: undefined;
      onAgentChange?: undefined;
    }
  | {
      general?: false;
      value: ExecutionPreferences;
      onChange: (next: ExecutionPreferences) => void;
      /** Lists configured agents below the accounts and lets the caller switch between them. */
      agentId?: string | null;
      /** Personal defaults, which decide the harness and account shown for a listed agent. */
      agentDefaults?: Record<string, ExecutionPreferences>;
      onAgentChange?: (agentId: string, value: ExecutionPreferences) => void;
    }
);

function catalogHarness(agent: AvailableAgent) {
  return nativeCodingAgentForAvailableAgent(agent)?.harness ?? agent.harness;
}

/** The composer's popup for saved choices: accounts, agents, model, reasoning, speed, approval. */
export function ExecutionDefaultsFields(props: Props) {
  const {
    host,
    value,
    inherited,
    disabled,
    general,
    agentId,
    agentDefaults,
    onAgentChange,
    onOpenChange,
    managed,
  } = props;
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const available = useAvailableAgents({ enabled: props.agents === undefined });
  const catalog = selectableSessionAgents(props.agents ?? available.data ?? []);
  const harnesses = catalog.filter((agent) => isHarnessTarget(agent) && !!catalogHarness(agent));
  const effective: Preferences = { ...inherited, ...value };
  const harness = typeof effective.harness === "string" ? effective.harness : null;
  const active = harnesses.find((agent) => catalogHarness(agent) === harness);
  const selectedAgent = catalog.find((agent) => agent.id === agentId);
  const customAgent = selectedAgent && !isHarnessTarget(selectedAgent) ? selectedAgent : undefined;
  const profiles = !!host?.harness_accounts && host.status === "online" && !host.sandbox_provider;
  const { targets, identityList } = useComposerTargets({
    agents: onAgentChange ? catalog : harnesses,
    agentDefaults,
    host,
    profiles,
    identitiesEnabled: !managed && !host?.sandbox_provider,
  });
  const identities = identityList.identities;
  const identity = identities.find(
    (item) => item.id === effective.account && item.harness === harness,
  );
  const profile = identity?.profiles.find((item) => item.host_id === host?.host_id);
  const modelCatalog = useHostModelOptions(
    host?.host_id ?? null,
    harness ?? "",
    !!harness && host?.status === "online",
    { poll: open },
  );
  const models: readonly NativeModelOption[] =
    modelCatalog.data ??
    (harness === "claude-native"
      ? CLAUDE_NATIVE_MODELS.map(({ id, label }) => ({ id, displayName: label }))
      : []);
  const modelId = typeof effective.model === "string" ? effective.model : null;
  const model = models.find((item) => (modelId ? item.id === modelId : item.isDefault));
  const efforts = nativeEffortOptions(harness, models, modelId) ?? [];
  const modes = launchPermissionModes(harness);
  const speedTier = model?.codex_service_tier_default;
  const verifiedSpeed = speedTier === "default" || speedTier === "priority";
  const allowSpeed =
    harness === "codex-native" &&
    !managed &&
    !host?.sandbox_provider &&
    !isLastUsed(effective.account) &&
    (!effective.account || profile?.account_id === null) &&
    (verifiedSpeed || typeof effective.speed === "string");
  const prefix = "execution-defaults";

  function text(field: Field) {
    const current = effective[field];
    if (isLastUsed(current) || (general && current === undefined)) return "Last used";
    return current ?? "Default";
  }

  function apply(patch: Preferences) {
    const next: Preferences = Object.fromEntries(
      Object.entries({ ...value, ...patch }).filter(([, choice]) => choice !== undefined),
    );
    if (props.general) props.onChange(next);
    // Only General can hold a remembered choice.
    else if (!Object.values(next).some(isLastUsed)) props.onChange(next as ExecutionPreferences);
  }

  /** Drop fixed choices that belong to another harness or account, inherited ones included. */
  function drop(...fields: ConcreteField[]): Preferences {
    return Object.fromEntries(
      fields
        .filter((field) => typeof effective[field] === "string")
        .map((field) => [field, typeof inherited?.[field] === "string" ? null : undefined]),
    );
  }

  function pickAccount(target: ComposerTarget) {
    const account = target.accountId ?? null;
    const switched = target.harness !== harness;
    // Picking the current harness and account again changes nothing.
    if (!customAgent && target.agent.id === agentId && account === (effective.account ?? null))
      return;
    const patch: Preferences = {
      ...(switched ? drop("model", "effort", "speed", "approval") : {}),
      ...(account !== (effective.account ?? null) ? drop("speed") : {}),
      account,
    };
    if (onAgentChange && !customAgent) {
      if (!switched && selectedAgent) return apply({ ...patch, harness: undefined });
      return onAgentChange(target.agent.id, { account });
    }
    apply({ ...patch, harness: target.harness });
  }

  const isSource = (field: Field) =>
    general ? value[field] === undefined || isLastUsed(value[field]) : value[field] === undefined;
  const source = general ? lastUsed : undefined;
  const sourceLabel = (field: Field) => {
    if (general) return "Last used";
    const from = inherited?.[field];
    return typeof from === "string" ? `Inherit (${valueLabel(field, from)})` : "Inherit";
  };

  function valueLabel(field: Field, id: string) {
    if (field === "model") {
      const row = models.find((item) => item.id === id);
      return row ? nativeModelLabel(row) : id;
    }
    if (field === "effort") return normalizeEffortLabel(id) || id;
    if (field === "approval") return modes.find((item) => item.value === id)?.label ?? id;
    if (field === "speed") return id === "priority" ? "Fast" : "Standard";
    return id;
  }

  function resets(field: "model" | "effort"): ComposerConfigChoice[] {
    return [
      {
        key: field + "-source",
        label: sourceLabel(field),
        checked: isSource(field),
        testId: `${prefix}-${field}-source`,
        onSelect: () => apply({ [field]: source }),
      },
      {
        key: field + "-default",
        label: "Harness default",
        checked: value[field] === null,
        testId: `${prefix}-${field}-default`,
        onSelect: () => apply({ [field]: null }),
      },
    ];
  }

  // Profile IDs belong to one machine. Save the account identity that links them instead.
  const options: ComposerTarget[] = [];
  for (const target of targets) {
    if (target.group === "agents" || target.accountId !== null) continue;
    options.push({
      ...target,
      label: identities.some((item) => item.harness === target.harness)
        ? `${target.agent.display_name} machine login`
        : target.agent.display_name,
      // Another machine can run this later, so a local sign-in problem is not a blocker.
      disabledReason: undefined,
    });
    if (managed || host?.sandbox_provider) continue;
    const own = targets.filter((item) => item.agent.id === target.agent.id);
    const listed = new Set<string | null | undefined>();
    for (const item of identities.filter((entry) => entry.harness === target.harness)) {
      const link = item.profiles.find((entry) => entry.host_id === host?.host_id);
      const local = own.find((entry) => entry.accountId === link?.account_id);
      if (link) listed.add(link.account_id);
      options.push({
        ...target,
        accountId: item.id,
        label: item.name,
        disabledReason: undefined,
        needsSetup: false,
        detail: !host
          ? undefined
          : target.needsSetup
            ? `Not set up on ${host.name}`
            : !link
              ? `Not linked on ${host.name}`
              : local?.disabledReason,
      });
    }
    for (const local of own) {
      if (local.accountId && !listed.has(local.accountId))
        options.push({ ...local, disabledReason: "Link it in Settings → Harnesses first" });
    }
  }
  for (const { detail, disabledReason, ...target } of targets) {
    if (target.group === "agents")
      options.push({
        ...target,
        detail: [detail, disabledReason].filter(Boolean).join(" · ") || undefined,
      });
  }
  const account = composerTargetSection({
    targets: options,
    prefix,
    selectedAgentId: agentId ?? null,
    selectedAccountAgentId: active?.id ?? null,
    selectedAccountId: isLastUsed(effective.account) ? undefined : (effective.account ?? null),
    onSelect: (target) =>
      target.group === "agents" ? onAgentChange?.(target.agent.id, {}) : pickAccount(target),
  });
  const bareHarness =
    active ?? targets.find((target) => target.group === "accounts" && !target.needsSetup)?.agent;
  if (customAgent && bareHarness) {
    account.agents?.unshift({
      key: "no-agent",
      label: "No agent",
      note: `Run ${bareHarness.display_name} directly`,
      checked: false,
      testId: `${prefix}-no-agent`,
      onSelect: () => {
        const { harness: _harness, ...rest } = value as ExecutionPreferences;
        // Choices made for the agent's own SDK have no meaning on another harness.
        onAgentChange?.(bareHarness.id, active ? rest : {});
      },
    });
  }
  const accountSource = isSource("harness") && isSource("account");
  if (accountSource) account.choices.forEach((row) => (row.checked = false));
  if (!onAgentChange || customAgent) {
    account.choices.unshift({
      key: "account-source",
      label: general ? "Last used" : "Inherit from agent",
      checked: accountSource,
      testId: `${prefix}-account-source`,
      onSelect: () =>
        apply({
          model: undefined,
          effort: undefined,
          speed: undefined,
          approval: undefined,
          harness: source,
          account: source,
        }),
    });
  }

  const mode = modes.find((option) => option.value === effective.approval);
  const approvalOptions = [
    { value: SOURCE, label: sourceLabel("approval") },
    { value: RESET, label: "Harness default" },
    ...modes,
  ];
  const approval = isSource("approval")
    ? SOURCE
    : typeof value.approval === "string"
      ? value.approval
      : RESET;
  const fast = (effective.speed ?? speedTier) === "priority";
  const missing = (field: "model" | "effort", known: boolean): ComposerConfigChoice[] =>
    typeof value[field] === "string" && !known
      ? [{ key: "missing", label: `${value[field]} (not listed)`, checked: true, disabled: true }]
      : [];
  const shownAgent = customAgent ?? active;
  const accountName =
    identity?.name ?? (typeof effective.account === "string" ? "Unavailable account" : undefined);
  const modelName = modelId ? valueLabel("model", modelId) : text("model");
  const who =
    customAgent?.display_name ??
    active?.display_name ??
    harness ??
    (general ? "Last used" : (props.placeholder ?? "Choose an account"));
  const summary = [...new Set([who, accountName, modelName])].filter(Boolean).join(" · ");
  const terms = search.trim().toLowerCase().split(/\s+/);
  const speedName = effective.speed
    ? valueLabel("speed", String(effective.speed))
    : verifiedSpeed
      ? valueLabel("speed", speedTier)
      : "Account default";

  return (
    <div className="min-w-0 space-y-1" data-testid={prefix}>
      <HarnessPicker
        columns
        configOpen
        modal
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setSearch("");
          onOpenChange?.(next);
        }}
        contentSide="bottom"
        contentAlign="start"
        trigger={{
          type: "button",
          label: "Execution settings, " + summary,
          model: summary,
          effort: harness
            ? typeof effective.effort === "string"
              ? valueLabel("effort", effective.effort)
              : undefined
            : undefined,
          disabled,
          testIdPrefix: prefix,
          "data-testid": prefix + "-trigger",
          icon: shownAgent && (
            <ComposerAgentIcon
              agent={{ name: shownAgent.name, harness: harness ?? shownAgent.harness }}
            />
          ),
          className:
            "h-8 w-full justify-between rounded-lg border border-input bg-transparent px-2.5 text-foreground hover:bg-transparent hover:text-foreground dark:bg-input/30",
          labelClassName: "max-w-none flex-1 text-ui",
        }}
      >
        <ComposerConfigSections
          columns
          account={account}
          models={{
            testId: prefix + "-models",
            header: "Model",
            leading: harness ? (
              <Input
                aria-label="Search models"
                placeholder="Search models…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                data-testid={prefix + "-model-search"}
              />
            ) : (
              <p className="px-2 py-1 text-xs text-muted-foreground">
                Choose an account to pick a fixed model.
              </p>
            ),
            choices: [
              ...resets("model"),
              ...models
                .filter((item) =>
                  terms.every((term) =>
                    `${item.id} ${nativeModelLabel(item)}`.toLowerCase().includes(term),
                  ),
                )
                .map((item) => ({
                  key: "model:" + item.id,
                  label: nativeModelLabel(item),
                  title: nativeModelTooltip(item),
                  checked: item.id === value.model,
                  data: { "data-model-id": item.id },
                  onSelect: () =>
                    apply({ ...(item.id !== modelId ? drop("speed") : {}), model: item.id }),
                })),
              ...missing(
                "model",
                models.some((item) => item.id === value.model),
              ),
            ],
          }}
          efforts={{
            testId: prefix + "-effort",
            header: "Reasoning",
            choices: [
              ...resets("effort"),
              ...efforts.map((item) => ({
                key: "effort:" + item.value,
                label: item.label,
                checked: item.value === value.effort,
                data: { "data-effort-level": item.value },
                onSelect: () => apply({ effort: item.value }),
              })),
              ...missing(
                "effort",
                efforts.some((item) => item.value === value.effort),
              ),
            ],
          }}
          extra={
            allowSpeed
              ? [
                  {
                    testId: prefix + "-speed",
                    header: "Speed",
                    choices: [
                      {
                        key: "speed-source",
                        label: general ? "Account default" : sourceLabel("speed"),
                        checked: isSource("speed"),
                        testId: prefix + "-speed-source",
                        onSelect: () => apply({ speed: undefined }),
                      },
                    ],
                  },
                ]
              : undefined
          }
          speed={
            allowSpeed
              ? {
                  key: "__fast__",
                  label: "Fast",
                  checked: fast,
                  title: "Fast increases usage",
                  testId: prefix + "-fast",
                  onSelect: () => apply({ speed: fast ? "default" : "priority" }),
                }
              : undefined
          }
          approval={
            <ComposerPermissionPicker
              label="Permissions"
              harness={harness}
              testIdPrefix={prefix}
              value={approvalOptions.find((option) => option.value === approval)?.label ?? approval}
              selectedValue={approval}
              options={approvalOptions}
              description={mode?.description}
              onSelect={(next) =>
                apply({ approval: next === SOURCE ? source : next === RESET ? null : next })
              }
            />
          }
        />
      </HarnessPicker>
      <p className="px-2 text-xs text-muted-foreground" data-testid={prefix + "-summary"}>
        {harness === "codex-native" && <>Speed: {speedName} · </>}
        Permissions: {mode?.label ?? text("approval")}
      </p>
      {modelCatalog.isError && (
        <p role="status" className="px-2 text-xs text-muted-foreground">
          Model list unavailable. Saved choices are kept.
        </p>
      )}
      {identityList.error && (
        <p role="status" className="px-2 text-xs text-muted-foreground">
          Could not load accounts.
        </p>
      )}
    </div>
  );
}
