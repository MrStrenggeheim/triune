// Modified for Triune.
// Runtime companion to the `ConversationState` type: its key set and its
// initial values.
//
// Both are derived from the type via exhaustive records, so adding a field to
// `ConversationState` fails the build here rather than silently skipping the
// split or the reset. The key set is what `createConversationStore`'s setter
// uses to route a patch — a key missing from it would write conversation state
// onto the app-global store instead, where it would look correct until a second
// conversation existed.

import type { ConversationState } from "./chatStore";

// Exhaustive by construction: `Record<keyof ConversationState, true>` rejects a
// missing key and a stale one.
const CONVERSATION_STATE_KEY_MAP: Record<keyof ConversationState, true> = {
  redirectToConversationId: true,
  flashItemId: true,
  pendingComposerAttachments: true,
  blocks: true,
  pendingUserMessages: true,
  settledShellInputs: true,
  activeResponse: true,
  interruptRequest: true,
  interruptedResponseIds: true,
  status: true,
  sessionStatus: true,
  turnRetry: true,
  workspaceSwitching: true,
  workspaceObservation: true,
  backgroundTaskCount: true,
  backgroundTasks: true,
  blockedOn: true,
  isNativeTerminalSession: true,
  nativeVendorOwnsModel: true,
  boundAgentId: true,
  boundAgentName: true,
  loadingConversation: true,
  conversationLoadError: true,
  sessionModelOverride: true,
  sessionReasoningEffort: true,
  sessionModelSeeded: true,
  sessionHostId: true,
  costControlModeOverride: true,
  subagentRoutingOverride: true,
  codexPlanMode: true,
  claudePermissionMode: true,
  codexApprovalMode: true,
  hasMoreHistory: true,
  loadingMoreHistory: true,
  oldestItemId: true,
  historyWindowStartPosition: true,
  historyWindowRestorePosition: true,
  transcriptCheckpoint: true,
  llmModel: true,
  pendingModelChange: true,
  sessionHarness: true,
  subAgentName: true,
  contextWindow: true,
  tokensUsed: true,
  sessionCostUsd: true,
  sessionUsageByModel: true,
  gitBranch: true,
  todos: true,
  codexModelOptions: true,
  terminalPending: true,
  viewers: true,
  sandboxStatus: true,
  sandboxActionDismissed: true,
  startupPending: true,
  hasStartupInputReceipts: true,
  mcpStartup: true,
  mcpStartupLaunch: true,
  btwSidechat: true,
  abortController: true,
  runnerLaunchedAt: true,
  failedSendDraft: true,
  pendingRetryStableId: true,
  restoredSendDraft: true,
  sendLatchedAt: true,
  historyGeneration: true,
  awaitingSideChatFor: true,
};

const CONVERSATION_STATE_KEYS = new Set<string>(Object.keys(CONVERSATION_STATE_KEY_MAP));

/** Whether `key` names conversation-scoped state (vs. app-global or an action). */
export function isConversationStateKey(key: string | symbol): key is keyof ConversationState {
  return typeof key === "string" && CONVERSATION_STATE_KEYS.has(key);
}

/**
 * A conversation's state before anything is bound — what a cold load starts
 * from, and what `switchTo` used to reset the single active slot to.
 */
export function createInitialConversationState(): ConversationState {
  return {
    redirectToConversationId: null,
    flashItemId: null,
    pendingComposerAttachments: [],
    blocks: [],
    pendingUserMessages: [],
    settledShellInputs: [],
    activeResponse: null,
    interruptRequest: null,
    interruptedResponseIds: [],
    status: "idle",
    sessionStatus: "idle",
    turnRetry: null,
    workspaceSwitching: false,
    workspaceObservation: null,
    backgroundTaskCount: 0,
    backgroundTasks: [],
    blockedOn: null,
    isNativeTerminalSession: false,
    nativeVendorOwnsModel: false,
    boundAgentId: null,
    boundAgentName: null,
    loadingConversation: false,
    conversationLoadError: null,
    sessionModelOverride: null,
    sessionReasoningEffort: null,
    sessionModelSeeded: false,
    sessionHostId: null,
    costControlModeOverride: null,
    subagentRoutingOverride: null,
    codexPlanMode: false,
    claudePermissionMode: "",
    codexApprovalMode: "",
    hasMoreHistory: false,
    loadingMoreHistory: false,
    oldestItemId: null,
    historyWindowStartPosition: null,
    historyWindowRestorePosition: null,
    transcriptCheckpoint: null,
    llmModel: null,
    pendingModelChange: null,
    sessionHarness: null,
    subAgentName: null,
    contextWindow: null,
    tokensUsed: null,
    sessionCostUsd: null,
    sessionUsageByModel: null,
    gitBranch: null,
    todos: [],
    codexModelOptions: [],
    terminalPending: false,
    viewers: [],
    sandboxStatus: null,
    sandboxActionDismissed: null,
    startupPending: false,
    hasStartupInputReceipts: false,
    mcpStartup: null,
    mcpStartupLaunch: { pending: false, dismissed: false },
    btwSidechat: null,
    abortController: null,
    runnerLaunchedAt: null,
    failedSendDraft: null,
    pendingRetryStableId: null,
    restoredSendDraft: null,
    sendLatchedAt: null,
    historyGeneration: 0,
    awaitingSideChatFor: null,
  };
}
