// Modified for Triune.
import { useState } from "react";
import { OperationStatus } from "@/components/ui/loading";
import { SettingsLabel } from "@/components/SettingsLabel";
import { RoutingModelSelect, MODEL_SELECT_DEFAULT } from "@/components/HarnessConfigControls";
import { SelectItem } from "@/components/ui/select";
import { useHostModelOptions } from "@/hooks/useHosts";
import { CLAUDE_NATIVE_MODELS } from "@/lib/claudeNativeModels";
import { nativeModelLabel } from "@/lib/composerModelLabel";
import {
  hasModelOnlyPicker,
  readDefaultModels,
  writeDefaultModel,
} from "@/lib/defaultModelPreferences";
import { nativeCodingAgentForHarness } from "@/lib/nativeCodingAgents";

const REMEMBERED = "__remembered__";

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
