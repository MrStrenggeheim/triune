// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useId, useState } from "react";
import { SettingsLabel } from "@/components/SettingsLabel";
import { BellIcon, Music2Icon, Volume2Icon } from "lucide-react";
import { SelectedBadge } from "@/components/theme/CardRadioGroup";
import { selectionCardClass } from "@/components/ui/selection-card";
import { CONTROL_FOCUS_CLASS } from "@/lib/designContract";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  completionChannelEnabled,
  toggleCompletionChannel,
  useCompletionMode,
} from "@/lib/completionPreference";
import { playCompletionTone, prepareCompletionTone } from "@/lib/completionTone";
import {
  enrollPushSubscription,
  isPushSubscriptionSupported,
  preparePushEnrollment,
  removePushSubscription,
  type PushEnrollment,
} from "@/lib/pushSubscription";

const channels = [
  { id: "system", label: "System notification", Icon: BellIcon },
  { id: "tone", label: "Soft tone", Icon: Music2Icon },
] as const;

export function CompletionNotificationSettings() {
  const mode = useCompletionMode();
  const labelId = useId();
  const [previewFailed, setPreviewFailed] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <SettingsLabel
        labelId={labelId}
        label="Chat completion"
        description="Choose how this device announces a finished chat."
      />
      <div role="group" aria-labelledby={labelId} className="flex flex-wrap gap-2">
        {channels.map(({ id, label, Icon }) => {
          const selected = completionChannelEnabled(mode, id);
          return (
            <div key={id} className="relative">
              <button
                type="button"
                aria-pressed={selected}
                data-testid={`completion-mode-${id}`}
                onClick={() => {
                  const next = toggleCompletionChannel(id);
                  setPreviewFailed(false);
                  if (id === "tone" && completionChannelEnabled(next, "tone"))
                    prepareCompletionTone();
                }}
                className={cn(
                  selectionCardClass(
                    selected,
                    "relative flex min-h-11 cursor-pointer items-center gap-2 py-2 pl-3 text-left outline-none",
                  ),
                  CONTROL_FOCUS_CLASS,
                  id === "tone" ? "pr-[76px] [@media(pointer:coarse)]:pr-[92px]" : "pr-9",
                )}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                {label}
                {selected && <SelectedBadge className="top-1/2 right-2.5 -translate-y-1/2" />}
              </button>
              {id === "tone" && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Preview tone"
                  className="absolute top-1/2 right-9 -translate-y-1/2 [@media(pointer:coarse)]:size-11"
                  onClick={async () => setPreviewFailed(!(await playCompletionTone()))}
                >
                  <Volume2Icon aria-hidden="true" />
                </Button>
              )}
            </div>
          );
        })}
      </div>
      {previewFailed && (
        <p role="status" className="text-sm text-muted-foreground">
          This app couldn’t play the tone.
        </p>
      )}
      {isPushSubscriptionSupported() && <PhonePushSettings disabled={mode === "off"} />}
    </div>
  );
}

function PhonePushSettings({ disabled }: { disabled: boolean }) {
  const [enrollment, setEnrollment] = useState<PushEnrollment | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void preparePushEnrollment(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setEnrollment(result);
      },
      () => {
        if (!controller.signal.aborted) setError("Couldn’t load phone push settings.");
      },
    );
    return () => controller.abort();
  }, [attempt]);

  if (enrollment === null) return null;
  const toggle = async () => {
    setError("");
    if (!enrollment) {
      setAttempt((value) => value + 1);
      return;
    }
    setBusy(true);
    try {
      if (enrollment.enrolled) await removePushSubscription(enrollment);
      else await enrollPushSubscription(enrollment);
      setEnrollment({ ...enrollment, enrolled: !enrollment.enrolled });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t update phone push.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col items-start gap-2">
      <SettingsLabel
        label="Phone push"
        description="Receive a system alert when the app is closed and another device hasn’t handled the completion."
      />
      <Button
        type="button"
        variant="outline"
        disabled={busy || (disabled && !enrollment?.enrolled) || (!enrollment && !error)}
        onClick={toggle}
      >
        {enrollment?.enrolled
          ? "Disable phone push"
          : !enrollment && error
            ? "Retry phone push"
            : "Enable phone push"}
      </Button>
      {error && (
        <p role="status" className="text-sm text-muted-foreground">
          {error}
        </p>
      )}
    </div>
  );
}
