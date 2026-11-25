// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useId } from "react";
import { SettingsLabel } from "@/components/SettingsLabel";
import { CardRadioGroup, type CardRadioOption } from "@/components/theme/CardRadioGroup";
import { Button } from "@/components/ui/button";
import {
  setCompletionMode,
  useCompletionMode,
  type CompletionMode,
} from "@/lib/completionPreference";
import { playCompletionTone, prepareCompletionTone } from "@/lib/completionTone";

const choices: readonly CardRadioOption<CompletionMode>[] = [
  { value: "system", testId: "completion-mode-system", body: "System notification" },
  { value: "tone", testId: "completion-mode-tone", body: "Soft tone" },
  { value: "off", testId: "completion-mode-off", body: "Off" },
];

export function CompletionNotificationSettings() {
  const mode = useCompletionMode();
  const labelId = useId();
  return (
    <div className="flex flex-col gap-3">
      <SettingsLabel
        labelId={labelId}
        label="Chat completion"
        description="Choose how this device announces a finished chat."
      />
      <CardRadioGroup
        labelledBy={labelId}
        value={mode}
        onSelect={(next) => {
          setCompletionMode(next);
          if (next === "tone") prepareCompletionTone();
        }}
        items={choices}
        className="flex flex-wrap gap-2"
        cardClassName="min-h-9 justify-center px-3 py-2 pr-8 text-left"
      />
      {mode === "tone" && (
        <Button
          type="button"
          variant="outline"
          className="self-start"
          onClick={() => void playCompletionTone()}
        >
          Preview tone
        </Button>
      )}
    </div>
  );
}
