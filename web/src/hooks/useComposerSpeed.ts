// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ComposerConfigChoice } from "@/components/composer/ComposerConfigSections";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isSingleUserMode } from "@/lib/capabilities";
import { LEVEL_OWNER } from "@/lib/permissionsApi";
import { sessionMetadataAuthority, updateSession } from "@/lib/sessionsApi";
import type { CodexServiceTier, NativeModelOption, Session } from "@/lib/types";
import { useConversationChatStore } from "@/workbench/ScopedChatStore";
import { useSession } from "./useSession";

interface SpeedOptions {
  model: NativeModelOption | null | undefined;
  disabled: boolean;
}

// Only the server verifies the runtime and config/thread tier. Raw defaultServiceTier is an offer.
function verifiedTier(model: SpeedOptions["model"]) {
  const tier = model?.codex_service_tier_default;
  return tier === "default" || tier === "priority" ? tier : undefined;
}

function fastChoice(
  tier: CodexServiceTier,
  disabled: boolean,
  select: (next: CodexServiceTier) => void,
): ComposerConfigChoice {
  const checked = tier === "priority";
  return {
    key: "__fast__",
    label: "Fast",
    title: "Fast increases usage",
    testId: "codex-service-tier-fast",
    checked,
    disabled,
    onSelect: disabled ? undefined : () => select(checked ? "default" : "priority"),
  };
}

export function useDraftSpeed({
  model,
  disabled,
  scopeKey,
  preferred,
}: SpeedOptions & {
  scopeKey: string;
  /** Saved speed, used until the user picks one. */ preferred?: CodexServiceTier;
}) {
  const inherited = verifiedTier(model);
  const key = inherited ? JSON.stringify([scopeKey, model?.id, model?.model]) : null;
  const [pick, setPick] = useState<{ key: string; tier: CodexServiceTier } | null>(null);
  // Forget a paid selection even when the previous account or model is reselected.
  if (pick && pick.key !== key) setPick(null);
  const speed = pick?.key === key ? pick.tier : key ? preferred : undefined;
  const speedChoice =
    inherited && key
      ? fastChoice(speed ?? inherited, disabled, (tier) => setPick({ key, tier }))
      : undefined;
  return { speedChoice, speed };
}

export function useSessionSpeed({
  model,
  disabled,
  apply,
}: SpeedOptions & {
  apply: (change: () => Promise<unknown>) => Promise<void>;
}): ComposerConfigChoice | undefined {
  const useChatStore = useConversationChatStore();
  const id = useChatStore((state) => state.conversationId);
  const client = useQueryClient();
  const info = useServerInfo();
  const { session, error } = useSession(verifiedTier(model) ? id : null);
  if (!id || !model || !verifiedTier(model) || error || session?.id !== id) return;
  if (
    session.permissionLevel == null
      ? !isSingleUserMode(info)
      : session.permissionLevel < LEVEL_OWNER
  )
    return;
  // A launch preview or another account's host probe cannot authorize Fast.
  const row = session.codexModelOptions?.find((option) => option.id === model.id);
  const inherited = verifiedTier(row);
  if (!inherited) return;
  const tier = session.codexServiceTier ?? inherited;
  if (tier !== "default" && tier !== "priority") return;
  const authority = sessionMetadataAuthority();
  const key = ["session", id];
  return fastChoice(tier, disabled, (next) => {
    void apply(async () => {
      if (
        useChatStore.getState().conversationId !== id ||
        sessionMetadataAuthority() !== authority ||
        client.getQueryData(key) !== session ||
        client.isMutating({ mutationKey: ["switch-session-harness-account", authority, id] })
      )
        return;
      const confirmed = await updateSession(id, { codexServiceTier: next });
      if (sessionMetadataAuthority() !== authority) return;
      if (confirmed.id !== id || confirmed.codexServiceTier !== next) {
        await client.invalidateQueries({ queryKey: key, exact: true });
        throw new Error("Codex did not confirm the requested speed.");
      }
      if (client.getQueryData(key) !== session) {
        await client.invalidateQueries({ queryKey: key, exact: true });
        return;
      }
      // The PATCH response may omit runner-backed catalog data.
      client.setQueryData<Session>(
        key,
        (current) => current && { ...current, codexServiceTier: confirmed.codexServiceTier },
      );
    });
  });
}
