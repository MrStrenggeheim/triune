// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { hasPendingOwnElicitation } from "@/lib/blocks";
import { normalizeEffortLabel } from "@/lib/composerModelLabel";
import { readHarnessAccountObservation } from "@/lib/harnessAccountBinding";
import { getCurrentUserId } from "@/lib/identity";
import {
  useNativeAvailable,
  useNativeSurface,
  useNativeSuspension,
  type NativeAction,
} from "@/lib/nativeWorkspace";
import { randomUUID } from "@/lib/randomUUID";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import type { ChatState } from "@/store/chatStore";
import { useConversationChatStore } from "@/workbench/ScopedChatStore";
import type { ComposerConfigChoice } from "./ComposerConfigSections";

interface ModelChoices {
  open: boolean;
  setOpen: (open: boolean) => void;
  accountOrAgent: string;
  harness: string;
  loading: boolean;
  models?: readonly ComposerConfigChoice[];
  effort: string | null;
  levels: (key: string) => readonly string[];
  confirm: (key: string, effort?: string) => boolean;
}

interface SessionPicker extends ModelChoices {
  sessionId: string | null;
  hostId?: string | null;
  agentId?: string;
  webOpen: boolean;
  configure: () => void;
}

export interface NativeModelConfig extends ModelChoices {
  scopeKey: string | null;
  versionKey?: string;
  current: () => boolean;
}

function idle(chat: ChatState) {
  return (
    chat.status === "idle" &&
    chat.sessionStatus === "idle" &&
    !chat.activeResponse &&
    !chat.loadingConversation &&
    !chat.workspaceSwitching &&
    !chat.terminalPending &&
    !chat.startupPending &&
    !hasPendingOwnElicitation(chat.blocks, chat.conversationId) &&
    chat.pendingModelChange === null
  );
}

function snapshot(picker: ModelChoices) {
  const { models, effort, open, accountOrAgent, harness, loading } = picker;
  if (!models?.length || !accountOrAgent) return null;
  const selected = models.find((choice) => choice.checked);
  const ids = new Set<string>();
  const options = [];
  for (const choice of models) {
    const { key, label } = choice;
    // The full menu explains unavailable rows and distinguishes a reset from a literal ID.
    if (!choice.onSelect || choice.disabled || typeof label !== "string" || ids.has(key))
      return null;
    ids.add(key);
    options.push({
      id: key,
      label,
      efforts: picker
        .levels(key)
        .map((id) => ({ id, label: id ? normalizeEffortLabel(id) : "Default" })),
    });
  }
  const current = options.find((option) => option.id === selected?.key);
  if (effort !== null && !current?.efforts.some(({ id }) => id === effort)) return null;
  if (!options.some((option) => option.efforts.length)) return null;
  return {
    open,
    accountOrAgent,
    harness,
    loading,
    models: options,
    model: current?.id ?? null,
    effort,
  };
}

/** The session picker stays registered while closed so the native composer can open it. */
export function useNativeModelPicker(picker: SessionPicker) {
  const available = useNativeAvailable();
  useNativeSuspension(picker.webOpen);
  const store = useConversationChatStore();
  const ready = store((chat) => available && !!picker.sessionId && idle(chat));
  const harness = store((chat) => chat.sessionHarness);
  const routing = store((chat) => chat.costControlModeOverride);
  const { sessionId, agentId, hostId } = picker;
  // An account probe can finish after the sheet opens. Bind confirmation to that exact catalog.
  const account =
    ready && sessionId ? JSON.stringify(readHarnessAccountObservation(sessionId)) : undefined;
  return useNativeModelSurface(
    {
      ...picker,
      scopeKey: ready ? JSON.stringify([sessionId, hostId, agentId, harness]) : null,
      versionKey: account,
      current: () => {
        const chat = store.getState();
        return (
          !!sessionId &&
          chat.conversationId === sessionId &&
          chat.sessionHarness === harness &&
          idle(chat) &&
          chat.costControlModeOverride === routing &&
          chat.sessionReasoningEffort === picker.effort &&
          JSON.stringify(readHarnessAccountObservation(sessionId)) === account
        );
      },
    },
    picker.configure,
  );
}

/** Both owners publish display-only choices. Only the owner can commit a validated pair. */
export function useNativeModelSurface(
  picker: NativeModelConfig | undefined,
  configure: () => void,
) {
  const available = useNativeAvailable();
  const scopeKey = picker?.scopeKey;
  const authority = available && scopeKey && getCurrentUserId() ? sessionMetadataAuthority() : null;
  const scope = useMemo(() => (authority && scopeKey ? randomUUID() : null), [authority, scopeKey]);
  const data = scope && picker ? snapshot(picker) : null;
  const version = data && JSON.stringify([scope, data, picker?.versionKey]);
  const revision = useMemo(() => (version ? randomUUID() : null), [version]);
  const state = data && revision ? { ...data, revision } : null;
  const currentRevision = useRef(revision);
  useLayoutEffect(() => {
    currentRevision.current = revision;
    return () => {
      currentRevision.current = null;
    };
  }, [revision]);
  const submitted = useRef(false);
  const open = picker?.open;
  const setOpen = picker?.setOpen;
  function handle(action: NativeAction) {
    if (
      !state ||
      !picker ||
      !setOpen ||
      currentRevision.current !== revision ||
      sessionMetadataAuthority() !== authority
    )
      return false;
    if (action.type === "dismiss") {
      if (!open || submitted.current) return false;
      submitted.current = true;
      setOpen(false);
      return true;
    }
    if (!picker.current()) return false;
    if (action.type === "open") {
      if (open) return false;
      submitted.current = false;
      setOpen(true);
      return true;
    }
    if (!open || submitted.current) return false;
    if (action.type === "configure") {
      submitted.current = true;
      setOpen(false);
      configure();
      return true;
    }
    if (action.type !== "confirm" || state.loading || action.detail !== revision) return false;
    const model = state.models.find(({ id }) => id === action.id);
    if (!model) return false;
    const supported = model.efforts.length
      ? model.efforts.some(({ id }) => id === action.value)
      : action.value === undefined;
    if (!supported || !picker.confirm(model.id, action.value)) return false;
    submitted.current = true;
    setOpen(false);
    return true;
  }
  const active = useNativeSurface("model", scope, state, handle);
  useEffect(() => {
    if (open && (!revision || !active)) setOpen?.(false);
  }, [open, revision, active, setOpen]);
  return () => active && handle({ type: "open" });
}
