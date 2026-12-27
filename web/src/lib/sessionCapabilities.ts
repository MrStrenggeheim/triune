// Modified for Triune.
/** UI-only session capability gates, derived from the live session snapshot. */
import type { PendingInput, Session } from "@/lib/types";
import type { ChatState } from "@/store/chatStore";
import { parseEvent } from "./sse";

function awaitingDelivery({ communication }: Pick<PendingInput, "communication">): boolean {
  return !(communication?.kind === "peer" && communication.delivery_state === "failed");
}

/** Match the host move's pending-input checks without counting recovered drafts. */
export function hostSwitchActivityReason(
  sessionId: string | null | undefined,
  state: Pick<
    ChatState,
    "conversationId" | "loadingConversation" | "pendingUserMessages" | "queuedMessages" | "blocks"
  >,
  snapshot: Session | null,
): string | undefined {
  if (!sessionId) return undefined;
  // Once bound, live receipts supersede the cached session's original pending lists.
  const live = state.conversationId === sessionId && !state.loadingConversation;
  const inputs = live ? state.pendingUserMessages : snapshot?.pendingInputs;
  if (inputs?.some(awaitingDelivery)) return "Wait for the agent to read pending messages.";
  if (state.queuedMessages.some((message) => message.conversationId === sessionId))
    return "Send or remove shelf messages before switching.";

  // Even nonblocking questions must stay on the machine that requested them.
  const pending = live
    ? state.blocks.some(
        (block) =>
          block.type === "elicitation" &&
          block.status === "pending" &&
          (block.targetSessionId == null || block.targetSessionId === sessionId),
      )
    : snapshot?.pendingElicitations?.some((raw) => {
        const event = parseEvent("response.elicitation_request", raw);
        return (
          event?.type === "elicitation_request" &&
          (event.targetSessionId == null || event.targetSessionId === sessionId)
        );
      });
  return pending ? "Resolve pending approvals and questions before switching hosts." : undefined;
}

export const SANDBOX_FORK_UNSUPPORTED = "Forking this sandbox session is not supported yet.";
export const SANDBOX_SWITCH_HOST_UNSUPPORTED =
  "Switching hosts is not supported for this sandbox session yet.";
export const SESSION_ACTIONS_LOADING = "Checking session capabilities…";
export const SESSION_ACTIONS_UNAVAILABLE =
  "Unable to check session capabilities. Reload to try again.";

export interface SessionActionSource {
  labels?: Record<string, string | null> | null;
  /** Session snapshot shape. */
  hostId?: string | null;
  /** Sidebar ConversationSummary wire shape. */
  host_id?: string | null;
}

export function sessionActionRestrictions(
  session: SessionActionSource | null | undefined,
  host?: { sandbox_provider?: string | null },
): { forkDisabledReason?: string; switchHostDisabledReason?: string } {
  // The embedded deployment derives this marker alongside its managed-fork ban,
  // regardless of provider. It is distinct from core `host_type: managed` launches.
  const unsupportedSource =
    session?.labels?.["omnigent.host_type"] === "managed" || host?.sandbox_provider === "arclet";
  return {
    forkDisabledReason: unsupportedSource ? SANDBOX_FORK_UNSUPPORTED : undefined,
    switchHostDisabledReason:
      unsupportedSource || host?.sandbox_provider ? SANDBOX_SWITCH_HOST_UNSUPPORTED : undefined,
  };
}

const CLAUDE_NATIVE_WRAPPER = "claude-code-native-ui";
const CODEX_NATIVE_WRAPPER = "codex-native-ui";
const PI_NATIVE_WRAPPER = "pi-native-ui";
const DEVIN_NATIVE_WRAPPER = "devin-native-ui";

// Reasoning-effort ladder per server ``EffortFamily`` (``/v1/harnesses`` →
// ``capabilities.effort``). Mirrors ``omnigent/util/reasoning_effort.py``;
// ``codex-native`` is per-model and ``none`` has no ladder, so neither is here.
// ``ultra`` is omitted from ``pi`` as it aliases to ``max``.
const EFFORT_FAMILY_LEVELS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["low", "medium", "high", "xhigh", "max"],
  openai: ["none", "minimal", "low", "medium", "high", "xhigh"],
  gemini: ["low", "medium", "high"],
  copilot: ["low", "medium", "high", "xhigh"],
  pi: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
};

/**
 * The effort ladder a harness's declared effort family offers.
 *
 * :param family: ``capabilities.effort`` from ``/v1/harnesses``, e.g.
 *     ``"anthropic"``; ``null`` / unknown / ``"none"`` yield no ladder.
 * :returns: Ordered effort ids, empty when the family has no ladder.
 */
export function effortLevelsForFamily(family: string | null | undefined): readonly string[] {
  return (family && EFFORT_FAMILY_LEVELS[family]) || [];
}

/**
 * Fail-closed gate for Web UI reasoning-effort controls.
 *
 * :param session: Session or sidebar row carrying labels. ``null`` or missing
 *     labels fail closed.
 * :param effortFamily: The declared effort family of the session's harness,
 *     supplied only for a NON-native harness (claude-sdk, codex, …) whose
 *     effort rides the session's ``reasoning_effort`` into the SDK executor.
 * :returns: True for native sessions with effort controls and top-level
 *     sessions advertising model-specific levels or a known SDK family.
 */
export function supportsEffortControl(
  session:
    | {
        labels?: Record<string, string | null> | null;
        harness?: string | null;
        parentSessionId?: string | null;
        codexModelOptions?: readonly { supportedReasoningEfforts?: readonly unknown[] }[];
      }
    | null
    | undefined,
  effortFamily: string | null = null,
): boolean {
  const wrapper = session?.labels?.["omnigent.wrapper"];
  if (
    wrapper === CLAUDE_NATIVE_WRAPPER ||
    wrapper === CODEX_NATIVE_WRAPPER ||
    wrapper === PI_NATIVE_WRAPPER ||
    // Devin has no --effort flag: effort is a model-variant suffix the executor
    // recombines and re-applies via /model, so the in-chat effort dial is live.
    wrapper === DEVIN_NATIVE_WRAPPER ||
    (wrapper == null &&
      session?.parentSessionId == null &&
      ["codex-native", "claude-native", "pi-native", "devin-native"].includes(
        session?.harness ?? "",
      )) ||
    (session?.parentSessionId == null &&
      session?.codexModelOptions?.some((option) => option.supportedReasoningEfforts?.length))
  ) {
    return true;
  }
  // A sub-agent child takes no input of its own, so it gets no dial even when
  // its harness family has a ladder; a missing session stays fail-closed.
  return (
    session != null &&
    wrapper == null &&
    session.parentSessionId == null &&
    effortLevelsForFamily(effortFamily).length > 0
  );
}
