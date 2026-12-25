// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { nativeEffortOptions } from "@/components/HarnessConfigControls";
import {
  CLAUDE_NATIVE_DEFAULT_PERMISSION_MODE,
  claudePermissionModeFromSession,
} from "@/lib/claudePermissionMode";
import { codexApprovalModeFromSession } from "@/lib/codexApprovalMode";
import { codexPlanModeFromSession } from "@/lib/codexPlanMode";
import { formatStatusModelLabel, normalizeEffortLabel } from "@/lib/composerModelLabel";
import { nativeCodingAgentForSession } from "@/lib/nativeCodingAgents";
import {
  CODEX_NATIVE_BYPASS_APPROVAL_VALUE,
  CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY,
  launchPermissionModes,
  permissionModeConcept,
} from "@/lib/nativeHarnessModes";
import type { Session } from "@/lib/types";
import type { ChatState } from "@/store/chatStore";

/** The only Codex mode that the server sets after asking, because it is broader. */
export const BROADER_CODEX_SETTINGS = {
  harness: "codex-native",
  approval: "ask-for-approval",
} as const;

export function broaderCodexReason(claudeMode: string | null) {
  return claudeMode === CLAUDE_NATIVE_DEFAULT_PERMISSION_MODE
    ? "Claude asks before every edit and command, while Codex’s closest mode does both inside the workspace without asking."
    : "Codex’s closest mode edits files and runs commands inside the workspace without asking.";
}

type PermissionState = Pick<
  ChatState,
  "claudePermissionMode" | "codexApprovalMode" | "codexPlanMode"
>;

export function chatPermission(
  session: Session,
  state: PermissionState = {
    claudePermissionMode: claudePermissionModeFromSession(session) ?? "",
    codexApprovalMode: codexApprovalModeFromSession(session) ?? "",
    codexPlanMode: codexPlanModeFromSession(session),
  },
): string {
  if (nativeCodingAgentForSession(session)?.harness !== "codex-native")
    return state.claudePermissionMode;
  if (state.codexPlanMode) return "read-only";
  return session.labels?.[CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY] === "1"
    ? CODEX_NATIVE_BYPASS_APPROVAL_VALUE
    : state.codexApprovalMode;
}

/**
 * The mode the server gives a Claude or Codex chat in the other one. Null means the
 * machine's own default, which replaces full access and applies to all other harnesses.
 */
export function carriedPermission(
  from: string | null | undefined,
  mode: string,
  to: string | null | undefined,
): string | null {
  const pair = [from, to].sort().join();
  const concept = permissionModeConcept(from, mode);
  if (pair !== "claude-native,codex-native" || concept === "full-access") return null;
  if (to === "claude-native") return concept === "read-only" ? "plan" : "default";
  if (concept === "read-only") return "read-only";
  return concept === "automatic" ? "approve-for-me" : BROADER_CODEX_SETTINGS.approval;
}

/** What a chat is set to. The server clears all but the permission on another harness. */
export interface ChatChoices {
  harness: string | null | undefined;
  permission: string;
  effort: string | null;
  /** Named choices that mean nothing on another harness. */
  bound: string[];
}

export function readChatChoices(session: Session, state: ChatState): ChatChoices {
  const bound = [
    state.sessionModelOverride &&
      `model ${formatStatusModelLabel(state.sessionModelOverride, state.codexModelOptions)}`,
    session.codexServiceTier === "priority" && "Fast speed",
    Object.keys(session.labels ?? {}).some((key) => key.startsWith("omnigent.mcp_service.")) &&
      "connector accounts",
  ];
  return {
    harness: session.harness,
    permission: chatPermission(session, state),
    effort: state.sessionReasoningEffort,
    bound: bound.filter((choice) => typeof choice === "string"),
  };
}

/** Repeat the reasoning level where the new harness has it. Returns what the chat lost. */
export async function restoreChatChoices(
  sessionId: string,
  harness: string | null | undefined,
  previous: ChatChoices,
  getState: () => ChatState,
): Promise<string[]> {
  const { permission, effort } = previous;
  const lost = [...previous.bound];
  if (carriedPermission(previous.harness, permission, harness) === null) {
    const modes = launchPermissionModes(previous.harness);
    lost.push(`permission ${modes.find(({ value }) => value === permission)?.label ?? permission}`);
  }
  if (!effort) return lost;
  const levels = nativeEffortOptions(harness, getState().codexModelOptions, null) ?? [];
  // An unloaded catalog cannot rule a level out. The harness decides then.
  const kept =
    (!levels.length || levels.some(({ value }) => value === effort)) &&
    (await getState()
      .setEffort(effort, sessionId)
      .then(
        () => true,
        () => false,
      ));
  return kept ? lost : [...lost, `reasoning ${normalizeEffortLabel(effort)}`];
}
