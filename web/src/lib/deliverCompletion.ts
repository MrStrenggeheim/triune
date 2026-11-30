// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import {
  getNotificationPermission,
  showCompletionNotification,
  type ShowNotificationParams,
} from "./browserNotifications";
import { isTranscriptAtBottom } from "./chatScrollPreference";
import { completionChannelEnabled, getCompletionMode } from "./completionPreference";
import { playCompletionTone } from "./completionTone";
import { fetchLastAssistantText } from "./lastAssistantText";
import { isDesktopUnlocked, isElectronShell, isNativeShell } from "./nativeBridge";

export type CompletionOutcome = "notified" | "tone_started" | "silenced" | "unable";

function focusedTranscriptAtBottom(sessionId: string): boolean {
  const surfaces = document.querySelectorAll<HTMLElement>("[data-focused-transcript]");
  const transcript = [...surfaces].find(
    (element) => element.dataset.focusedTranscript === sessionId,
  );
  const viewport = transcript?.querySelector<HTMLElement>(".transcript-hide-native-scrollbar");
  return viewport ? isTranscriptAtBottom(viewport) : true;
}

export async function deliverCompletion({
  sessionId,
  notification,
  isFocused,
  isCurrent,
  alreadyNotified = false,
  allowOlderShell = false,
}: {
  sessionId: string;
  notification: ShowNotificationParams;
  isFocused: () => boolean;
  isCurrent: () => boolean;
  alreadyNotified?: boolean;
  allowOlderShell?: boolean;
}): Promise<CompletionOutcome> {
  const mode = getCompletionMode();
  if (mode === "off") return "unable";
  const suppressTone = () => isFocused() && focusedTranscriptAtBottom(sessionId);
  const suppressSystem = () => isFocused() || alreadyNotified;
  const current = () => isCurrent() && getCompletionMode() === mode;
  const available = async () =>
    current() &&
    (!isElectronShell() || (await isDesktopUnlocked({ allowMissing: allowOlderShell }))) &&
    current();

  const deliverTone = async (): Promise<CompletionOutcome> => {
    if (
      !suppressTone() &&
      (await playCompletionTone(async () => (await available()) && !suppressTone()))
    ) {
      return "tone_started";
    }
    return suppressTone() && (await available()) ? "silenced" : "unable";
  };
  const deliverSystem = async (): Promise<CompletionOutcome> => {
    if (suppressSystem()) return (await available()) ? "silenced" : "unable";
    if (!isNativeShell() && getNotificationPermission() !== "granted") return "unable";
    const preview = await fetchLastAssistantText(sessionId);
    if (!(await available())) return "unable";
    if (suppressSystem()) return "silenced";
    return (await showCompletionNotification({
      ...notification,
      body: preview ?? notification.body,
    }))
      ? "notified"
      : "unable";
  };

  const [system, tone] = await Promise.all([
    completionChannelEnabled(mode, "system") ? deliverSystem() : "unable",
    completionChannelEnabled(mode, "tone") ? deliverTone() : "unable",
  ] as const);
  if (system === "notified") return system;
  if (tone === "tone_started") return tone;
  if (mode === "both") return system === "silenced" && tone === "silenced" ? "silenced" : "unable";
  return mode === "system" ? system : tone;
}
