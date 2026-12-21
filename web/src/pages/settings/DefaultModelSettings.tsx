// Modified for Triune.
import { useState } from "react";
import { OperationStatus } from "@/components/ui/loading";
import { SettingsLabel } from "@/components/SettingsLabel";
import { RoutingModelSelect, MODEL_SELECT_DEFAULT } from "@/components/HarnessConfigControls";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type AvailableAgent, useAvailableAgents } from "@/hooks/useAvailableAgents";
import { type Host, useHostModelOptions } from "@/hooks/useHosts";
import { isAcpHarnessAgent, selectableSessionAgents } from "@/lib/agentGrouping";
import { CLAUDE_NATIVE_MODELS } from "@/lib/claudeNativeModels";
import { nativeModelLabel } from "@/lib/composerModelLabel";
import { readDefaultAgentId, writeDefaultAgentId } from "@/lib/defaultAgentPreferences";
import {
  hasModelOnlyPicker,
  readDefaultModels,
  writeDefaultModel,
} from "@/lib/defaultModelPreferences";
import { DEEPSEEK_HARNESS_ID, harnessReadinessOnHost } from "@/lib/harnessSetup";
import {
  nativeCodingAgentForAvailableAgent,
  nativeCodingAgentForHarness,
} from "@/lib/nativeCodingAgents";

const REMEMBERED = "__remembered__";

function defaultHarness(agent: AvailableAgent) {
  if (agent.mine || agent.builtin === false) return null;
  const native = agent.harness
    ? nativeCodingAgentForHarness(agent.harness)
    : nativeCodingAgentForAvailableAgent(agent);
  if (native) return native.agentName === agent.name ? native.harness : null;
  const { harness } = agent;
  if (!harness || (!isAcpHarnessAgent(agent) && harness !== DEEPSEEK_HARNESS_ID)) return null;
  return agent.name === harness.replace(/^acp:/, "") ? harness : null;
}

/** Share one catalog and one saved selection between the selector and the stars. */
export function useHarnessDefaults(host: Host | null) {
  const [defaultAgentId, setDefaultAgentId] = useState(readDefaultAgentId);
  const [saveFailed, setSaveFailed] = useState(false);
  const { data, isLoading, isPlaceholderData, isError } = useAvailableAgents({
    pinnedAgentIds: defaultAgentId ? [defaultAgentId] : [],
  });
  const catalog = selectableSessionAgents(data ?? []);
  const agents = catalog.filter((agent) => {
    const harness = defaultHarness(agent);
    return harness !== null && harnessReadinessOnHost(harness, host).reason === "ready";
  });
  const setDefault = (agentId: string | null) => {
    const saved = writeDefaultAgentId(agentId);
    setSaveFailed(!saved);
    if (saved) setDefaultAgentId(agentId);
    return saved;
  };
  return {
    defaultAgentId,
    savedAgent: catalog.find((agent) => agent.id === defaultAgentId),
    agents,
    loading: isLoading || isPlaceholderData,
    isError,
    setDefault,
    saveFailed,
  };
}

export function DefaultAgentControl({
  defaults,
}: {
  defaults: ReturnType<typeof useHarnessDefaults>;
}) {
  const { agents, defaultAgentId, savedAgent, loading, isError, setDefault, saveFailed } = defaults;
  const missing = defaultAgentId !== null && !agents.some((agent) => agent.id === defaultAgentId);
  const legacyAgent = savedAgent && defaultHarness(savedAgent) === null;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="settings-default-agent">
      <label className="flex min-w-0 flex-wrap items-center gap-2 text-ui">
        New sessions use
        <Select
          value={defaultAgentId ?? REMEMBERED}
          onValueChange={(value) => setDefault(value === REMEMBERED ? null : value)}
        >
          <SelectTrigger variant="ghost" aria-label="New sessions use" className="sm:max-w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={REMEMBERED}>Last used</SelectItem>
            {missing && (
              <SelectItem value={defaultAgentId} disabled>
                {legacyAgent
                  ? `${savedAgent.display_name} (saved agent)`
                  : loading && !savedAgent
                    ? "Loading saved agent…"
                    : `${savedAgent?.display_name ?? defaultAgentId} (unavailable)`}
              </SelectItem>
            )}
            {agents.map((agent) => (
              <SelectItem key={agent.id} value={agent.id}>
                {agent.display_name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      {isError && (
        <p role="status" className="text-sm text-muted-foreground">
          Agent catalog unavailable. Your saved default is unchanged.
        </p>
      )}
      {missing && !legacyAgent && !loading && !isError && (
        <p role="status" className="text-sm text-muted-foreground">
          Your saved default agent is unavailable. Choose another agent or Last used.
        </p>
      )}
      {saveFailed && (
        <p role="alert" className="text-sm text-destructive">
          Could not save the default agent in this browser or app.
        </p>
      )}
    </div>
  );
}

interface ModelSettingsProps {
  harness: string;
  hostId: string | null;
}

export function DefaultModelSettings({ harness, hostId }: ModelSettingsProps) {
  const native = nativeCodingAgentForHarness(harness);
  if (!native) return null;
  // Match New Chat's model_override gate. Codex and Devin have dedicated pickers.
  if (
    !native.capabilities?.includes("modelPicker") &&
    !hasModelOnlyPicker(native.harness) &&
    native.harness !== "codex-native" &&
    native.harness !== "devin-native"
  ) {
    return null;
  }
  return <ModelDefault key={native.harness} harness={native.harness} hostId={hostId} />;
}

function ModelDefault({ harness, hostId }: ModelSettingsProps) {
  const [defaults, setDefaults] = useState(readDefaultModels);
  const [saveFailed, setSaveFailed] = useState(false);
  const catalog = useHostModelOptions(hostId, harness, hostId !== null, { poll: false });
  const models =
    catalog.data?.map((model) => ({ id: model.id, label: nativeModelLabel(model) })) ??
    (harness === "claude-native" ? CLAUDE_NATIVE_MODELS : []);
  const saved = defaults[harness];
  const missing = !!saved && !models.some((model) => model.id === saved);
  const save = (choice: string) => {
    const model = choice === REMEMBERED ? undefined : choice === MODEL_SELECT_DEFAULT ? "" : choice;
    if (!writeDefaultModel(harness, model)) {
      setSaveFailed(true);
      return;
    }
    setDefaults(readDefaultModels());
    setSaveFailed(false);
  };
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="settings-default-models">
      <SettingsLabel
        label="Default model"
        description="Applies to this harness across hosts. Project settings and explicit choices take priority."
      />
      <RoutingModelSelect
        value={saved === undefined ? REMEMBERED : saved || MODEL_SELECT_DEFAULT}
        onValueChange={save}
        offerSmartRouting={false}
        testId="settings-default-model"
        ariaLabel="Default model"
        triggerVariant="ghost"
        models={models}
        defaultLabel="Harness default"
      >
        <SelectItem value={REMEMBERED}>Use last selected model</SelectItem>
        {missing && <SelectItem value={saved}>{saved}</SelectItem>}
      </RoutingModelSelect>
      {catalog.isFetching ? (
        <OperationStatus className="text-xs">Loading model catalog…</OperationStatus>
      ) : catalog.error || !models.length ? (
        <p role="status" className="text-xs text-muted-foreground">
          Connect a host with this harness to choose a model. Saved preferences remain available.
        </p>
      ) : missing ? (
        <p role="status" className="text-xs text-muted-foreground">
          The saved model is unavailable on this host. New sessions use the harness default.
        </p>
      ) : null}
      {saveFailed && (
        <p role="alert" className="text-sm text-destructive">
          Could not save the model default.
        </p>
      )}
    </div>
  );
}
