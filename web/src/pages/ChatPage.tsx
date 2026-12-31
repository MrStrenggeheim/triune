// Modified for Triune.
import type { SessionActivity } from "@/lib/parentTranscriptActivity";
import { useConversationDemand } from "@/workbench/ConversationDemand";
import { ConversationHydrationSkeleton } from "@/workbench/ConversationHydrationSkeleton";
import type { useConversationNavigation } from "@/workbench/ConversationNavigation";
import {
  useDiscardComposerFocus,
  useRequestedComposerFocus,
} from "@/workbench/useSessionComposerFocus";
import { useWorkbenchActions, useWorkbenchComposerFocus } from "@/workbench/WorkbenchContext";
import {
  openDurableSubchat,
  SUBCHAT_HISTORY_UNAVAILABLE,
  subchatBoundary,
} from "@/workbench/durableSubchat";
import { useScopedInitialPrompt } from "@/workbench/useScopedInitialPrompt";
import {
  useConversationChatStore,
  useConversationChatFocused,
  useConversationChatVisible,
  useIsScopedConversation,
} from "@/workbench/ScopedChatStore";
import {
  registerQuoteDestination,
  appendDraftText,
  insertQuoteDraft,
} from "@/lib/quoteDraftDestinations";
import { EmbeddedChatContext } from "@/components/chat/conversationScope";
import { useQueryClient } from "@tanstack/react-query";
import { FILE_ANNOTATION_EVENT, type FileAnnotation } from "@/shell/FileSelectionMenu";
import { WorkspaceSwitchControl } from "@/components/composer/WorkspaceSwitchControl";
import { SelectionPopup } from "@/components/chat/SelectionPopup";
import { useLoadedConversations } from "@/hooks/useSidebarData";
import type { Conversation } from "@/hooks/useConversations";
import { useConversationRedirect } from "@/hooks/useConversationRedirect";
import { MAIN_CANVAS_ID } from "@/canvas/canvasLayout";
import { CANVAS_QUERY_PARAM, canvasLocation, isCanvasPathname } from "@/canvas/canvasNavigation";
import { useSkills } from "@/hooks/useSkills";
import {
  HarnessPicker,
  HarnessPickerConfigRow,
  HarnessPickerConfigPage,
} from "@/components/composer/HarnessPicker";
import {
  type ComponentProps,
  type ForwardedRef,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  forwardRef,
  memo,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { WandSparklesIcon, FileTextIcon, XIcon } from "lucide-react";
import { TooltipButton, Tooltip, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  composerSendShortcutKeys,
  KeyboardShortcutTooltipContent,
} from "@/components/KeyboardShortcut";
import { useLocation, useNavigate, useParams, useRebasePath } from "@/lib/routing";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSessionSpeed } from "@/hooks/useComposerSpeed";
import {
  ChatComposer,
  type ComposerKeyIntent,
  COMPOSER_COLUMN_WIDTH,
  COMPOSER_TEXT_INSET_CLASS,
  ComposerFeedbackRow,
  ComposerSendButton,
} from "@/components/composer/ChatComposer";
import { useNativeComposer } from "@/components/composer/useNativeComposer";
import { useNativeChatPane } from "@/hooks/useNativeChatPane";
import { ComposerMentionChips } from "@/components/composer/ComposerMentionChips";
import { ComposerAddMenu } from "@/components/composer/ComposerAddMenu";
import { ComposerAttentionShelf } from "@/components/composer/ComposerAttentionShelf";
import { VaultRequests } from "@/components/blocks/VaultReviewButton";
import { OperationStatus } from "@/components/ui/loading";
import { ReplyDraftBlocks } from "@/components/composer/ReplyDraftBlocks";
import {
  ComposerPermissionPicker,
  ComposerConfigTooltipRows,
} from "@/components/composer/ComposerControls";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useAppName } from "@/lib/branding";
import { hasPendingOwnElicitation } from "@/lib/blocks";
import { cn } from "@/lib/utils";
import { revealTextareaCaret } from "@/lib/textareaCaret";
import { QueuedMessagesStrip } from "@/pages/QueuedMessagesStrip";
import { ChatImageGalleryProvider } from "@/components/ChatImageGallery";
import {
  serverSwitcherHiddenForSurface,
  useSurfaceFrontmost,
} from "@/hooks/useNativeServerSwitcher";
import { isIOSShell, onNativeSidebarDrag, setNativeServerSwitcherHidden } from "@/lib/nativeBridge";
import { type Agent, useSessionAgent, useAgents } from "@/hooks/useAgents";
import { agentDisplayLabel } from "@/components/AgentInfo";
import {
  BRAIN_HARNESS_LABELS,
  SMART_ROUTING_LABEL,
  useBrainHarnessLabels,
  useHarnessEffortFamilies,
} from "@/lib/agentLabels";
import { usePermissions, useSessionOwner } from "@/hooks/usePermissions";
import type { NativeModelOption, Session, SessionStatus, SkillSummary } from "@/lib/types";
import { usePromptHistory } from "@/hooks/usePromptHistory";
import { useReplyDraft } from "@/hooks/useReplyDraft";
import { useSessionModelLabel } from "@/hooks/useSessionModelLabel";
import { useModelPickerHotkey } from "@/hooks/useModelPickerHotkey";
import { useFocusComposerHotkey } from "@/hooks/useFocusComposerHotkey";
import { useAutoGrowTextarea } from "@/hooks/useAutoGrowTextarea";
import { useReplyDictation } from "@/hooks/useReplyDictation";
import {
  derivePermissionLevel,
  isOwnerLevel,
  isSessionSharedWithOthers,
} from "@/lib/permissionsApi";
import { getCurrentAuthorId } from "@/lib/identity";
import { toast } from "@/lib/notifications";
import { ApiError, retrySession } from "@/lib/sessionsApi";
import { getProject } from "@/lib/projectsApi";
import { PROJECT_LABEL_KEY } from "@/lib/sessionListCache";
import { findNativeModelOption, modelEffortLevels } from "@/lib/codexNativeModels";
import { modelConfigurationSourceRows } from "@/lib/modelConfigurationSource";
import {
  chatApplication,
  takeFailedSendDraft,
  ensureConversationStreamed,
  composerAttachmentKey,
  consumePendingInitialPrompt,
  holdsInitialDraft,
  isCodexTurn,
  queueBlockedBySnapshot,
  canRecallQueuedMessage,
  queuedMessageForTarget,
  serverOwnsMessageQueue,
  isStaleTempConvId,
  isTempConvId,
  type PendingInitialPrompt,
  type SendOptions,
} from "@/store/chatStore";
import {
  claudeNativeSubagentLabel,
  codexNativeSubagentLabel,
  isTerminalOnlyCodexSideChat,
  isNativeTerminalSession,
  nativeCodingAgentForSession,
  nativeCodingAgentForHarness,
  nativeCodingAgentForSubagentWrapper,
  WRAPPER_LABEL_KEY,
} from "@/lib/nativeCodingAgents";
import {
  isSideChatCommand,
  newPendingSideChatId,
  supportsSideChat,
  usesNativeSideChatFork,
} from "@/lib/sideChat";
import { shouldQueueSend } from "@/lib/messageQueue";
import { readAlwaysSteer } from "@/lib/alwaysSteerPreferences";
import { shouldHideSubchatHistory } from "@/lib/inheritedHistory";
import { useNativeChildCapabilities } from "@/hooks/useNativeChildCapabilities";
import { nativeChildReadOnlyReason, type NativeChildCapabilities } from "@/lib/nativeChildControls";
import { skillInvocationPrefix } from "@/lib/harnessSetup";
import {
  BROADER_CODEX_SETTINGS,
  broaderCodexReason,
  readChatChoices,
  restoreChatChoices,
} from "@/lib/harnessSwitch";
import { DEVIN_NATIVE_PERMISSION_MODES } from "@/lib/nativeHarnessModes";
import { readSubmitWithModEnter } from "@/lib/composerSendShortcutPreferences";
import {
  buildMentionPreamble,
  deliverInlineMentions,
  inlineMentions,
  detectMentionAt,
  type MentionItem,
  mentionMarkerFor,
  type MentionState,
  parseMentionToken,
  rankMentionEntries,
} from "@/lib/composerMentions";
import { useMentionBrowser } from "@/hooks/useMentionBrowser";
import {
  captureSessionDraft,
  composerDraftRevision,
  getSessionDraft,
  hydrateSessionDraft,
  promoteSessionDraft,
  setSessionDraft,
  type SessionDraft,
} from "@/lib/sessionDrafts";
import {
  appendReplyQuote,
  emptyReplyLine,
  restoreReplyDraft,
  serializeReplyDraft,
  snapshotReplyDraft,
  type ReplyQuoteAnchor,
  type ComposerDraft,
  type StoredReplyDraft,
} from "@/lib/replyDraft";
// Re-exported so existing tests importing these from "./ChatPage" keep working
// after the pure helpers moved to the shared lib.
export { detectMentionAt, mentionMarkerFor };
export type { MentionItem, MentionState };
// Bubble rendering, scroll helpers, and the working-indicator cluster moved to
// chatBubbleParts to break the ChatPage ↔ Transcript cycle. Re-exported so
// existing importers (tests + components) that reach them via "./ChatPage"
// keep working. SessionSharedContext and computeIsWorking are also imported
// back below for ChatPage's own use.
export {
  BubbleView,
  ConversationScrollRefBridge,
  HistoryAutoLoader,
  HistoryLoadingIndicator,
  JumpToTopButton,
  LatestTurnSpacer,
  SessionSharedContext,
  WORKING_MESSAGES,
  WorkingIndicator,
  bubbleKey,
  buildPendingBubbles,
  collectBubbleMarkdown,
  collectPendingElicitations,
  computeIsWorking,
  containsDisplayMath,
  containsMarkdownTable,
  extractUserText,
  isBackgroundTasksOnly,
  isSystemBubble,
  mergePendingBubbles,
  reorderCommittedRequestElicitations,
  shouldShowAuthorBadge,
  shouldShowWorkingIndicator,
  stripGatedSubagentRoutingChips,
  stripPendingElicitations,
  workingIndicatorLabel,
} from "@/components/chat/chatBubbleParts";
export type { ConversationScroller } from "@/components/chat/chatBubbleParts";
import {
  type ConversationScroller,
  SessionSharedContext,
  computeIsWorking,
} from "@/components/chat/chatBubbleParts";
import { useSession } from "@/hooks/useSession";
import { useOpenGithubTab } from "@/shell/FileViewerContext";
import { useSessionHostOnline, useSessionRunnerOnline } from "@/hooks/RunnerHealthProvider";
import { useReleaseHostHeldSends } from "@/hooks/useReleaseHostHeldSends";
import { useRefreshSessionStateOnRunnerOnline } from "@/hooks/useSessionOnlineRefresh";
import {
  type LivenessRow,
  type SessionLiveness,
  IMPORT_SOURCE_LABEL_KEY,
  livenessRowFromSession,
  useSessionLiveness,
} from "@/hooks/useSessionLiveness";
import { useMessageDeepLinkChatView } from "@/hooks/useMessageDeepLink";
import { useContextSearch } from "@/shell/ContextSearchContext";
import { conversationReadTimestamp, useMarkConversationSeen } from "@/hooks/useUnseenConversations";
import { useChildUpdatedAt } from "@/hooks/useChildSessions";
import { useFileDropTarget } from "@/hooks/useFileDropTarget";
import { useComposerAttachments } from "@/hooks/useComposerAttachments";
import { useSlashCompletion } from "@/hooks/useSlashCompletion";
import { isBrandHarness, useHostMcpServers, type HostMcpServer } from "@/hooks/useHarnessInventory";
import { useMcpRegistryCatalog, useRegistrySignIn } from "@/hooks/useMcpRegistry";
import {
  getSessionHost,
  sessionRoutingHostId,
  subscribeSessionHostChanges,
  parentIdFromLabels,
} from "@/lib/sessionHost";
import { HostBadge } from "@/components/HostBadge";
import {
  type McpServerRow,
  BUILTIN_SLASH_COMMANDS,
  isSlashCommandText,
  matchSlashCommandInvocation,
  skillDisplayNames,
  skillMenuDescription,
  SlashCommandMenu,
} from "@/components/SlashCommandMenu";
import { ComposerMentionMenu } from "@/components/composer/ComposerMentionMenu";
import { FileDropOverlay } from "@/components/FileDropOverlay";
import { FilePathAwareMessageResponse } from "@/components/blocks/ChatMarkdown";
import {
  useWorkspaceAllFiles,
  useWorkspaceEnvironment,
  useWorkspaceDirectory,
  type WorkspaceFile,
} from "@/hooks/useWorkspaceChangedFiles";
import { ComposerMicButton } from "@/components/ComposerMicButton";
import { ComposerAttachments } from "@/components/ComposerAttachments";
import { isCostRoutingSession, isSubagentRoutingSession } from "@/components/CostRoutingControl";
import { SMART_ROUTING_ARMS, smartRoutingSourceFor } from "@/lib/smartRoutingAvailability";
import { useHostModelOptions } from "@/hooks/useHosts";
import { useSandboxLaunchModelOptions } from "@/hooks/useSandboxModelOptions";
import { nativeModelLabel } from "@/components/HarnessConfigControls";
import {
  ComposerConfigSections,
  composerTargetSection,
  type ComposerConfigSection,
} from "@/components/composer/ComposerConfigSections";
import { useComposerConfigCycleHotkeys } from "@/hooks/useComposerConfigCycleHotkeys";
import { buildFusionSections } from "@/components/composer/fusionSections";
import { fusionOption, isFusionModelUid } from "@/lib/devinFusion";
import { ComposerWorkspaceStatus } from "@/components/composer/ComposerWorkspaceStatus";
import { ComposerPrLink } from "@/components/composer/ComposerPrLink";
import { ComposerContextRing } from "@/components/composer/ComposerContextRing";
import { useComposerGitStatus } from "@/hooks/useComposerGitStatus";
import { composerContextFromLabels } from "@/lib/composerContextAdapters";
import {
  compactModelTriggerLabel,
  formatStatusModelLabel,
  formatStatusEffortLabel,
  formatModelEffortStatusLabel,
  nativeModelTooltip,
} from "@/lib/composerModelLabel";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { SessionAccountFeedback } from "@/components/ConversationHeaderStatus";
import { ExecutionPermissionDialog } from "@/components/ExecutionPermissionDialog";
import { isPermissionConfirmationRequired } from "@/hooks/useExecutionDefaults";
import { useSessionHarnessAccount } from "@/hooks/useSessionHarnessAccount";
import { useNativeModelPicker } from "@/components/composer/useNativeModelPicker";
import { useAvailableAgents } from "@/hooks/useAvailableAgents";
import {
  isHarnessTarget,
  useComposerTargets,
  type ComposerTarget,
} from "@/hooks/useComposerTargets";
import { forkTargetCarriesHistory } from "@/lib/forkHarness";
import { supportsHarnessAccounts } from "@/hooks/useHarnessAccounts";
import { selectableSessionAgents } from "@/lib/agentGrouping";
import { useForkDialog } from "@/shell/ForkDialogContext";
import type { ServerInfo } from "@/lib/capabilities";
import { MainTerminalView } from "@/shell/MainTerminalView";
import { UNTITLED_CONVERSATION_LABEL } from "@/shell/sidebarNav";
import { ComposerAgentIcon } from "@/components/ComposerAgentIcon";
import { ResumeWithDirectoryDialog } from "@/shell/ResumeWithDirectoryDialog";
import { useSessionReconnect } from "@/hooks/useSessionReconnect";
import { ReconnectSessionDialog } from "@/shell/ReconnectSessionDialog";
import { useTerminalFirst } from "@/shell/TerminalFirstContext";
import { effortLevelsForFamily, supportsEffortControl } from "@/lib/sessionCapabilities";
import {
  CLAUDE_NATIVE_SWITCHABLE_PERMISSION_MODES,
  claudePermissionModeLabel,
  isClaudeNativeSession,
} from "@/lib/claudePermissionMode";
import {
  CODEX_NATIVE_RUNTIME_APPROVAL_PRESETS,
  codexApprovalModeLabel,
} from "@/lib/codexApprovalMode";
import { isCodexNativeSession } from "@/lib/codexPlanMode";
import { isPermissionModeCycleKey, nextCycledPermissionMode } from "@/lib/permissionModeCycle";
import { getCliServerUrl } from "@/lib/host";
import { useTriuneAnalytics } from "@/lib/analyticsEmit";
import { GoalDialog, CommandGoalDialog, useGoalState } from "@/components/goal";
import { useIsCoarsePointer } from "@/hooks/useIsCoarsePointer";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";
import { ConnectionIndicator } from "./ChatIndicators";
import { Transcript } from "@/components/chat/Transcript";

/** Server-info as consumers see it: the probe's result, or "loading". */
type ServerInfoValue = ServerInfo | "loading";

/**
 * Whether the deployment has smart routing at all. `"loading"` (the `/v1/info`
 * probe still in flight) reads as off, so no routing control flashes in and
 * then disappears on a server that has none.
 *
 * Source-agnostic: the gates below key on `smart_routing_enabled` alone because
 * which router answers doesn't change whether a session can be routed.
 */
function smartRoutingEnabled(serverInfo: ServerInfoValue): boolean {
  return serverInfo !== "loading" && serverInfo.smart_routing_enabled;
}

/**
 * Whether the session's own model can be routed per turn.
 *
 * SDK/bundle agent sessions need only the deployment flag. Native Claude
 * Code / Codex panes ARE routable per turn — the server injects the routed
 * pick via ``/model`` when ``cost_control_mode_override`` is on, the same
 * apparatus the create-time gear arms — but only when a router can answer
 * for their family (the server rejects a routing-on create otherwise): the
 * server can use an external router or the built-in judge.
 */
export function isCostRoutingEligible(
  serverInfo: ServerInfoValue,
  // Only the fields the guards below read, so a temp/optimistic session can be
  // evaluated from its seed without fabricating a whole Session. A real Session
  // is structurally assignable.
  session: Pick<Session, "agentName" | "parentSessionId" | "harness" | "labels"> | null | undefined,
): boolean {
  if (serverInfo === "loading" || !serverInfo.smart_routing_enabled) return false;
  if (!isCostRoutingSession(session)) return false;
  if (!isNativeTerminalSession(session)) return true;
  const native = nativeCodingAgentForSession(session);
  if (native === undefined || !SMART_ROUTING_ARMS.some((arm) => arm === native.harness)) {
    return false;
  }
  return (
    smartRoutingSourceFor({
      externalConfigured: serverInfo.smart_routing_sources.external,
      ossConfigured: serverInfo.smart_routing_sources.oss,
    }) !== null
  );
}

/**
 * Whether the session may control the routing of the sub-agents it spawns —
 * same deployment flag, wider session gate (native Claude/Codex included, and
 * every non-native top-level agent session regardless of harness).
 */
export function isSubagentRoutingEligible(
  serverInfo: ServerInfoValue,
  session: Session | null | undefined,
): boolean {
  return smartRoutingEnabled(serverInfo) && isSubagentRoutingSession(session);
}

/** How often `/mcp` re-reads the host inventory while a server waits on a sign-in. */
const HOST_MCP_SIGN_IN_POLL_MS = 5_000;

/** Only an http(s) page is ever opened from a host's sign-in report. */
const HOST_SIGN_IN_URL_RE = /^https?:\/\//i;

// Leading whitespace + the command token, so the composer overlay can tint
// just the `/command` or `$skill` and leave args in the default color.
const SLASH_COMMAND_SPLIT_RE = /^(\s*)([/$][A-Za-z0-9][\w:-]*)(?=\s|$)/;

/**
 * Split a command or skill draft for the composer highlight overlay. The token
 * is a known `commands` entry's full name (it may contain spaces or punctuation),
 * else the first `/command`-shaped word. Null for prose and paths like `/etc/hosts`.
 */
export function splitSlashCommand(
  value: string,
  commands: Iterable<string> = [],
): { before: string; token: string; after: string } | null {
  const token =
    matchSlashCommandInvocation(value, commands)?.command ??
    SLASH_COMMAND_SPLIT_RE.exec(value)?.[2];
  if (token === undefined) return null;
  const before = /^\s*/.exec(value)?.[0] ?? "";
  return { before, token, after: value.slice(before.length + token.length) };
}

// Iterate code points (not UTF-16 units) so emoji aren't cut mid-surrogate;
// prefer the last word boundary within 10 chars of the limit so we don't
// chop a word in half; trimEnd before the ellipsis so we never emit "foo  …".
function truncateTitle(raw: string, max = 60): string {
  const points = Array.from(raw);
  if (points.length <= max) return raw;
  const slice = points.slice(0, max - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > max - 10 ? lastSpace : slice.length;
  return slice.slice(0, cut).join("").trimEnd() + "…";
}

/** Legacy routes mirror the URL into the root store. Workbench supplies pane IDs directly. */
export function ChatPageRoute() {
  const { conversationId } = useParams<{ conversationId: string }>();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const rebasePath = useRebasePath();
  const store = useConversationChatStore();
  const activeConversationId = store((state) => state.conversationId);
  const loadingConversation = store((state) => state.loadingConversation);
  // A live temporary route may lose its registry entry while it promotes to a real ID.
  const stale = useMemo(() => isStaleTempConvId(conversationId), [conversationId]);
  const sessionId = isTempConvId(conversationId) ? undefined : conversationId;
  const { isLoading } = useSession(sessionId);
  useConversationDemand(sessionId, !isLoading, true);
  useEffect(() => {
    if (stale) {
      navigate(
        isCanvasPathname(pathname, rebasePath("/canvas"))
          ? canvasLocation(new URLSearchParams(search).get(CANVAS_QUERY_PARAM) ?? MAIN_CANVAS_ID)
          : "/",
        { replace: true },
      );
    } else {
      void store.getState().switchTo(conversationId ?? null, { observe: false });
    }
  }, [conversationId, navigate, pathname, rebasePath, search, stale, store]);
  useConversationRedirect(conversationId, !stale && activeConversationId === conversationId);

  if (!conversationId || stale) return null;
  const promotingTempConversation =
    isTempConvId(conversationId) &&
    activeConversationId !== null &&
    !isTempConvId(activeConversationId);
  if (
    loadingConversation ||
    (activeConversationId !== conversationId && !promotingTempConversation)
  )
    return <ConversationHydrationSkeleton />;
  return <ChatPage conversationId={conversationId} navigate={navigate} />;
}

interface ChatPageProps {
  conversationId: string;
  navigate: NonNullable<ReturnType<typeof useConversationNavigation>>;
  visible?: boolean;
}

export function ChatPage(props: ChatPageProps) {
  const { conversationId, visible = true } = props;
  const sessionId = isTempConvId(conversationId) ? undefined : conversationId;
  const { data } = useLoadedConversations();
  const rows = useMemo(() => data?.pages.flatMap((page) => page.data), [data]);
  // Keep the full sidebar list out of the chat's render inputs.
  return (
    <ChatPageContent
      {...props}
      activeConv={sessionId ? rows?.find((row) => row.id === sessionId) : undefined}
      sidebarLoaded={data !== undefined}
      sidebarReadAt={visible ? conversationReadTimestamp(sessionId, rows) : undefined}
    />
  );
}

const ChatPageContent = memo(function ChatPageContent({
  conversationId: urlConvId,
  navigate,
  visible = true,
  activeConv,
  sidebarLoaded,
  sidebarReadAt,
}: ChatPageProps & {
  activeConv?: Conversation;
  sidebarLoaded: boolean;
  sidebarReadAt?: number;
}) {
  const useChatStore = useConversationChatStore();
  const scoped = useIsScopedConversation();
  const embedded = useContext(EmbeddedChatContext);
  const queryClient = useQueryClient();
  // The id for every server-scoped fetch/hook — `undefined` while the URL holds
  // a client-only temp id, so none of them hit `/v1/sessions/<temp>/*` before
  // the session exists. `switchTo` still gets the raw `urlConvId`.
  const sessionConvId = isTempConvId(urlConvId) ? undefined : urlConvId;
  const appName = useAppName();
  // Optional first message handed off by the landing composer through the
  // shared chatStore (keyed by conversation id), not router state — router state
  // doesn't survive the embed's host-provided routing. Consumed read-once
  // in the effect below so a refresh/back can't replay it, then held here
  // so the auto-send effect re-runs once it's resolved.
  // Bundled with the conversation id it was consumed for so the auto-send
  // gate can reject a prompt that no longer matches the active session (the
  // session-switch leak — see shouldSendInitialPrompt). `null` until the
  // consume effect runs (or when no prompt was carried).
  const [initialPrompt, setInitialPrompt] = useState<{
    conversationId: string;
    prompt: PendingInitialPrompt;
  } | null>(null);
  // The conversation id we already auto-sent an initial prompt for, or
  // null. NOT a bare boolean: ChatPage stays mounted across `/c/:a` →
  // `/c/:b` (no route `key`), so a boolean once-guard would latch true
  // after the first auto-send and silently drop the prompt for every
  // subsequent new chat created without a full page reload. Keying the
  // guard by conversation id resets it per session while still covering
  // StrictMode's double-invoke and re-renders within one session.
  const initialPromptSentForConvRef = useRef<string | null>(null);
  // Caches the consumed prompt keyed by conversation id so the consume
  // effect is idempotent under StrictMode's setup→cleanup→setup
  // double-invoke. `consumePendingInitialPrompt` is destructive (get +
  // delete): the first invocation drains the store map, so a naive second
  // invocation would read null and last-write-wins would settle
  // `initialPrompt` to null — silently dropping the prompt in dev. By
  // memoizing the first result per conv id, the second invocation reuses
  // it. Keyed by id (not a bare value) so it still re-consumes for the
  // next conversation when ChatPage stays mounted across `/c/:a` → `/c/:b`.
  const consumedInitialPromptRef = useRef<{
    conversationId: string;
    prompt: PendingInitialPrompt | null;
  } | null>(null);
  const {
    data: agents,
    error: agentsError,
    refetch: refetchAgents,
  } = useAgents({ enabled: !urlConvId });

  // Pull the first message the landing composer stashed for this conversation,
  // if any. Read-once (consume deletes), so a refresh/back can't replay
  // it. Runs in an effect (not render) because consume mutates the store
  // map — calling it during render would double-consume under StrictMode.
  // The per-conv-id cache (consumedInitialPromptRef) makes the consume
  // idempotent across StrictMode's double-invoke: the first run drains the
  // map and caches the result; the second run reuses the cache instead of
  // re-consuming (which would read null and drop the prompt). Resetting to
  // null when no prompt is pending clears a prior conversation's value
  // when ChatPage stays mounted across `/c/:a` → `/c/:b`.
  useEffect(() => {
    if (!urlConvId) {
      setInitialPrompt(null);
      return;
    }
    const cached = consumedInitialPromptRef.current;
    const prompt =
      cached?.conversationId === urlConvId ? cached.prompt : consumePendingInitialPrompt(urlConvId);
    consumedInitialPromptRef.current = { conversationId: urlConvId, prompt };
    setInitialPrompt(prompt === null ? null : { conversationId: urlConvId, prompt });
  }, [urlConvId]);

  // Subscribe to the bits of store state we render. Each is a
  // primitive selector so re-renders fire only when that specific
  // field changes — no `useShallow` needed.
  //
  // The streaming-hot fields (`blocks`, `activeResponse`,
  // `pendingUserMessages`, `interruptedResponseIds`) are NOT subscribed here:
  // they live in <Transcript>, so an SSE frame re-renders that subtree alone
  // and this root (and the composer/chrome it feeds) bails out. See
  // the edge-stable boolean selectors for pending initial input and elicitations.
  const status = useChatStore((s) => s.status);
  const hasPendingInitialMessage = useChatStore((s) =>
    s.pendingUserMessages.some((message) => message.initialDraft !== undefined),
  );
  const sandboxStatus = useChatStore((s) => s.sandboxStatus);
  // True while the session's managed-sandbox launch is still running
  // (a failed launch is NOT "launching" — it gets normal unreachable
  // handling). Overrides the liveness-derived unreachable affordances
  // below, which misread the not-yet-host-bound session as stranded.
  const sandboxLaunching = sandboxStatus !== null && sandboxStatus.stage !== "failed";
  // Read runner liveness from the app-level batch poller (see
  // RunnerHealthProvider). `undefined` = not yet polled — the indicator
  // stays hidden until the first poll for this session resolves.
  const runnerOnline = useSessionRunnerOnline(sessionConvId);
  useRefreshSessionStateOnRunnerOnline(sessionConvId, runnerOnline);
  // OR'd into "Working…" so cross-client turns surface a shimmer.
  const sessionStatus = useChatStore((s) => s.sessionStatus);
  const backgroundTaskCount = useChatStore((s) => s.backgroundTaskCount);
  const loadingConversation = useChatStore((s) => s.loadingConversation);
  const activeConversationId = useChatStore((s) => s.conversationId);
  const conversationLoadError = useChatStore((s) => s.conversationLoadError);
  const boundAgentId = useChatStore((s) => s.boundAgentId);
  const boundAgentName = useChatStore((s) => s.boundAgentName);
  const composerSessionHarness = useChatStore((s) => s.sessionHarness);
  const composerSessionModelSeeded = useChatStore((s) => s.sessionModelSeeded);
  // Fallback for session-scoped agents (created by `triune run --server`):
  // the sessions-derived list only carries id+name, so fetch the full
  // agent object for the active session. Drives the picker's
  // name/description; the same react-query cache also feeds the header
  // info icon (AgentInfoButton) its tools & policies.
  const { data: boundAgentBySession } = useSessionAgent(sessionConvId ?? null);
  const hasMoreHistory = useChatStore((s) => s.hasMoreHistory);
  const loadingMoreHistory = useChatStore((s) => s.loadingMoreHistory);

  // Picker selection. ChatPage stays mounted across `/` to `/c/:id`,
  // so the pick survives sidebar clicks; resets on full page reload.
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const agentId = selectedAgentId ?? agents?.[0]?.id ?? null;
  useScopedInitialPrompt(urlConvId ?? "", scoped ? agentId : null);

  // Sync the picker to the conversation's bound agent when switching.
  // `boundAgentId` is `null` on `/`, during the snapshot fetch, and
  // for legacy conversations without an agent binding — leave the
  // picker alone in those cases.
  //
  // On the landing page, if the bound agent isn't in the cached list
  // (e.g. a new agent registered by a fresh `triune run` after load),
  // refetch on demand — useAgents is only enabled there.
  useEffect(() => {
    if (boundAgentId === null) return;
    setSelectedAgentId(boundAgentId);
    if (agents && !agents.some((a) => a.id === boundAgentId)) {
      void refetchAgents();
    }
  }, [boundAgentId, agents, refetchAgents]);

  // Auto-send the first message the landing composer stashed in the chatStore,
  // exactly once per conversation. Wait until the session is hydrated
  // (stream bound) — sending before bindStream connects would lose the
  // turn's events on the no-replay live-tail stream ("no response"). We do
  // NOT wait for the runner to be online: chatStore.send pushes the
  // optimistic bubble synchronously, so it renders the instant the stream
  // binds, and the server's POST /events handler holds the request open
  // while a host-bound runner spins up (connect grace + relaunch), 503ing
  // only if no runner ever appears. So a slow runner shows the bubble
  // immediately and resolves when it connects; a genuinely dead host
  // surfaces a failed send instead of a silently-dropped prompt on an
  // empty composer. Posting through chatStore.send is
  // agent-agnostic: event agents run a turn; native terminal agents
  // (Claude Code / Codex) have the runner inject the text into their
  // CLI. The consume effect above already read-once-deleted the prompt
  // from the store, so a refresh/back has nothing to replay. The ref
  // guard (set synchronously before send, keyed by conversation id) also
  // covers StrictMode's setup→cleanup→setup double-invoke: it persists
  // across the remount, so the second setup short-circuits and the prompt
  // sends once — while still resetting for the next conversation, since
  // ChatPage stays mounted across `/c/:a` → `/c/:b`.
  useEffect(() => {
    if (
      !shouldSendInitialPrompt({
        initialPrompt: initialPrompt?.prompt.text ?? null,
        initialPromptFileCount: initialPrompt?.prompt.files?.length ?? 0,
        promptConversationId: initialPrompt?.conversationId ?? null,
        sentForConversationId: initialPromptSentForConvRef.current,
        conversationId: urlConvId,
        loadingConversation,
        agentId,
      })
    ) {
      return;
    }
    // TypeScript can't see through the predicate's boolean return, so
    // re-check to narrow the types for send()/the template literal. The
    // predicate already guarantees these, so this never fires at runtime.
    if (initialPrompt === null || !agentId || !urlConvId) return;
    initialPromptSentForConvRef.current = urlConvId;
    const { send, sendSlashCommand } = useChatStore.getState();
    dispatchInitialPrompt(initialPrompt.prompt, agentId, send, sendSlashCommand, urlConvId);
  }, [initialPrompt, urlConvId, loadingConversation, agentId, useChatStore]);

  // Open state owned here (not inside MainAgentSurface) so the dialog
  // survives a re-mount of the chat surface. Declared BEFORE the
  // loading/error early-returns below — hooks must run in the same
  // order every render.
  // Unbound coding-clone resume: the directory picker, plus the message
  // the user tried to send (replayed once the bind brings the runner
  // online). Declared before the early-return guards (Rules of Hooks).
  const [resumeDirDialogOpen, setResumeDirDialogOpen] = useState(false);
  // The message the user tried to send into an unbound coding clone,
  // PINNED to the session it was typed in. ChatPage stays mounted across
  // `/c/:a → /c/:b`, so without the `sessionId` pin a stashed prompt
  // would replay into whatever session is active when a runner next comes
  // online — leaking the message into a different conversation. Keyed by
  // session id, it only ever replays into the clone it was meant for.
  const [pendingResumePrompt, setPendingResumePrompt] = useState<{
    sessionId: string;
    text: string;
    files: File[];
    replyDraft?: StoredReplyDraft;
  } | null>(null);

  // Replay the queued message once the picker's bind brings the runner
  // online — but ONLY while still viewing the session it was pinned to.
  // Waiting on runnerOnline (not firing immediately after the POST) avoids
  // racing the runner's async boot — same readiness gate the initial-prompt
  // effect uses. If the user switched away before the clone started, the
  // prompt stays pinned and waits; it never floats into another session.
  useEffect(() => {
    if (pendingResumePrompt === null || !agentId || !urlConvId) return;
    if (pendingResumePrompt.sessionId !== urlConvId) return;
    if (runnerOnline !== true) return;
    const { text, files, replyDraft } = pendingResumePrompt;
    setPendingResumePrompt(null);
    void useChatStore.getState().send(text, agentId, files, { replyDraft });
  }, [pendingResumePrompt, runnerOnline, agentId, urlConvId, useChatStore]);

  // Pending elicitation = parked on user input — suppress shimmer. Must
  // sit before the early-return guards below (Rules of Hooks). Read through
  // a boolean selector (not the whole `blocks` array): Zustand bails out when
  // the flag is unchanged, so `blocks` reference churn on every streaming
  // frame no longer re-renders this root — only an elicitation edge does.
  const hasPendingElicitation = useChatStore((s) =>
    hasPendingOwnElicitation(s.blocks, s.conversationId),
  );

  // Single-session snapshot (shared cache with chatStore.bindStream).
  // Must be declared BEFORE the early-return guards below — otherwise
  // the hook is skipped on renders that hit the loading/error branches,
  // tripping React's "rendered fewer hooks than expected".
  const { session: activeSession, isLoading: sessionLoading } = useSession(sessionConvId ?? null);
  const childUpdatedAt = useChildUpdatedAt(
    visible ? (activeSession?.parentSessionId ?? null) : null,
    sessionConvId,
  );
  const readTimestamp = visible
    ? conversationReadTimestamp(
        sessionConvId,
        undefined,
        activeSession?.updatedAt,
        Math.max(childUpdatedAt ?? -Infinity, sidebarReadAt ?? -Infinity),
      )
    : undefined;

  // Orchestrator-only: polly's children inherit its agentName, so the gate
  // needs the session predicate (parent linkage), not a bare name check. An
  // eligible session's Smart Routing option lives in the gear modal — Claude
  // Code / Codex fold it into the Model dropdown (the server routes native
  // panes per turn via /model injection); other routable agents get a
  // standalone Switch row.
  const serverInfo = useServerInfo();
  // A just-created (temp) conversation has no server session row yet, so
  // derive routing eligibility from the optimistic seed (bound agent + create
  // harness) through the SAME guards — never assume a temp id is eligible.
  const optimisticRoutingSession =
    activeSession == null && isTempConvId(activeConversationId) && boundAgentName != null
      ? { agentName: boundAgentName, parentSessionId: null, harness: composerSessionHarness }
      : null;
  const costRoutingEligible = isCostRoutingEligible(
    serverInfo,
    activeSession ?? optimisticRoutingSession,
  );
  // Sub-agent routing is a separate knob with a different gate: a native CLI
  // can't per-turn route itself, but the sub-agents it spawns are routed per
  // spawn — where the launch actually installed that apparatus. See
  // isSubagentRoutingSession for which classes qualify; for native sessions
  // this is their only routing control.
  const subagentRoutingEligible = isSubagentRoutingEligible(serverInfo, activeSession);

  const subAgentLabel = subAgentComposerLabel(activeSession);

  // Hoisted above the early-return guards so the title-update effect can read them.
  // Keep the parent's Stop action live while its turn waits on an elicitation.
  // Child activity and display suppression belong to `showsWorking` below.
  const isWorking =
    sessionStatus === "running" ||
    status === "streaming" ||
    hasPendingElicitation ||
    hasPendingInitialMessage;
  // Managed-sandbox stages own the in-progress slot with specific pipeline
  // copy. A normal terminal runner launch keeps the standard Working shimmer
  // so startup does not introduce a second, special chat state.
  const spinUpInFlight = sandboxLaunching;
  const showsWorking = computeShowsWorking(sessionStatus, {
    hasPendingElicitation,
    runnerOnline,
    backgroundTaskCount,
    // Optimistic: light up the moment this client dispatches, without waiting
    // for the server's ``running``. The sidebar row already reads this same
    // flag (``isStartingUp`` in Sidebar.tsx), so the two agreed only once the
    // server confirmed; now they agree immediately.
    localSendInFlight: status === "streaming" && !spinUpInFlight,
  });

  // A fork of a coding session carries the source id in this label (set by
  // fork_conversation). It is provenance — it persists after the clone is
  // bound — so it identifies the source (for the picker's prefill) but is
  // NOT sufficient to decide whether to OPEN the picker. Prefer the
  // snapshot's labels, falling back to the sidebar row.
  const forkSourceId =
    activeSession?.labels?.["triune.fork.source_id"] ??
    activeConv?.labels?.["triune.fork.source_id"] ??
    null;
  // Only an *unbound* fork (no workspace yet) routes the offline guard to
  // the directory picker — which binds + launches. A bound fork that is
  // merely offline gets the CLI reconnect dialog like any other session;
  // opening the picker for it would 400 ("already has a runner bound").
  // Mirrors the server's needs_workspace flag (fork label + workspace NULL).
  const isUnboundFork = isUnboundCodingFork({
    forkSourceId,
    workspace: activeSession?.workspace ?? activeConv?.workspace ?? null,
  });
  // An unbound session (no host, no runner — e.g. an imported one) routes the
  // offline guard to the directory picker (bind + launch a runner on a chosen
  // machine) instead of the terminal reconnect dead-end — but only when that
  // resume would actually work. The picker calls launch_runner, which requires
  // the caller to OWN the session (a shared non-owner 404s), and — for imports —
  // only harnesses that reconstruct context from the triune transcript carry
  // onto a chosen host (kimi can't resume at all; kiro/qwen resume from a local
  // file that lives on the original machine). Everything else falls through to
  // the reconnect path rather than a picker that would fail or start blank.
  // See unboundSessionResumableInApp. The picker itself handles the no-online-
  // host case, so we don't gate on host availability here.
  const importSource =
    activeSession?.labels?.[IMPORT_SOURCE_LABEL_KEY] ??
    activeConv?.labels?.[IMPORT_SOURCE_LABEL_KEY] ??
    null;
  const canResumeOnLocalHost = unboundSessionResumableInApp({
    unbound:
      (activeSession?.hostId ?? activeConv?.host_id ?? null) === null &&
      (activeSession?.runnerId ?? activeConv?.runner_id ?? null) === null,
    isOwner: isOwnerLevel(activeSession?.permissionLevel ?? activeConv?.permission_level ?? null),
    importSource,
  });

  // Author labels show only once a session is shared. A non-owner viewer
  // already implies a share; the owner needs the grant list (manage-only,
  // which the owner can read) to know they granted access to anyone else.
  // Hooks stay above the early-return guards (rules-of-hooks).
  const viewerId = getCurrentAuthorId();
  const { data: directSessionOwner } = useSessionOwner(
    viewerId !== null && activeConv?.owner == null ? (sessionConvId ?? null) : null,
  );
  const sessionOwner = activeConv?.owner ?? directSessionOwner ?? null;
  const viewerOwnsSession = sessionOwner !== null && sessionOwner === viewerId;
  const { data: ownerGrants } = usePermissions(viewerOwnsSession ? (sessionConvId ?? null) : null);
  const isSessionShared = isSessionSharedWithOthers(sessionOwner, viewerId, ownerGrants);

  // The open session's derived liveness — the single signal the chat
  // surface switches on to pick the right affordance (normal chat, a
  // non-blocking "wake the runner" hint, or the reconnect
  // dialog). See `useSessionLiveness`. `runnerOnline` above is still read
  // directly for terminal-view gating (the PTY is dead the moment the
  // runner tunnel drops, independent of host state).
  // `turnActive` (the chat-level status is "streaming" the instant a send
  // is dispatched) upgrades an asleep-but-host-up session to `starting`:
  // sending to a stopped runner relaunches it, and the user should see the
  // same "Connecting…" intermediate as a fresh launch rather than a gap.
  //
  // Fall back to the single-session snapshot when the sidebar row is absent
  // (a directly-opened `/c/:id`, a child/sub-agent, or an off-page session)
  // so `host_id` still reaches the hook — otherwise a host-bound, host-down
  // session misclassifies as `local_stranded` and shows the wrong reconnect
  // path. See `livenessRowFromSession`.
  //
  // Always source `host_resumable` from the session snapshot — the sidebar
  // `Conversation` row doesn't carry it. activeSession is loaded for the open
  // session, so a host-bound, host-down session whose host is a resumable
  // managed host classifies as `host_asleep` (composer open, send wakes it)
  // instead of dead-ending on `host_offline`.
  //
  // Also prefer the snapshot's `permissionLevel` over the sidebar row's when
  // it's resolved: the hook derives `host_offline`'s `isOwner` from this
  // level, and a deployment whose session list is owner-only (the caller's
  // effective level omitted) leaves the
  // row's `permission_level` null — which would read permissively as "owner"
  // and offer a non-owner the host-reconnect path. The single-session
  // snapshot always carries the authoritative level.
  const livenessRow: LivenessRow | null = activeConv
    ? {
        ...activeConv,
        permission_level: activeSession?.permissionLevel ?? activeConv.permission_level,
        host_resumable: activeSession?.hostResumable ?? false,
        kind: activeSession?.kind,
        // Skip the cold-boot grace for imports (nothing is booting) so the
        // resume picker shows at once. Snapshot labels win; sidebar row is the
        // fallback for an off-page session.
        imported: Boolean((activeSession?.labels ?? activeConv.labels)?.[IMPORT_SOURCE_LABEL_KEY]),
      }
    : livenessRowFromSession(activeSession);
  // Host-switch launch marker; see the store field. Keeps this surface's
  // liveness in step with AppShell's, which drives the startup spinner.
  const runnerLaunchedAt = useChatStore((s) => s.runnerLaunchedAt);
  const liveness = useSessionLiveness(sessionConvId ?? undefined, livenessRow, {
    turnActive: status === "streaming",
    launchedAt: runnerLaunchedAt,
  });

  // Browser tab title: "● Title" while the main session is working so
  // background tabs signal parent activity without duplicating child-session
  // badges from the sidebar/Agents rail. An open-but-untitled session
  // (no synthesized title yet) reads as "New session" to match its
  // sidebar row; the landing page (no active session) stays "Triune".
  // Sub-agent (child) sessions are absent from the sidebar list, so
  // ``activeConv`` is null and the title would otherwise read "New session";
  // name the tab after the sub-agent instead, mirroring the header.
  const subAgentTabTitle =
    activeSession?.parentSessionId != null
      ? (boundAgentBySession?.name ?? boundAgentName ?? subAgentLabel ?? null)
      : null;
  useEffect(() => {
    if (scoped) return;
    const fallback = urlConvId ? UNTITLED_CONVERSATION_LABEL : appName;
    const base = truncateTitle(activeConv?.title ?? subAgentTabTitle ?? fallback);
    document.title = showsWorking ? `● ${base}` : base;
  }, [activeConv?.title, subAgentTabTitle, showsWorking, urlConvId, appName, scoped]);

  const sessionModelOptions = useChatStore((s) => s.codexModelOptions);
  const llmModel = useChatStore((s) => s.llmModel);
  const sessionModelOverrideForEffort = useChatStore((s) => s.sessionModelOverride);
  // Pre-catalog fallback: a fresh native session's own catalog only arrives
  // once its CLI is up (codex answers model/list after app-server boot,
  // ~15s cold), which left the gear's Model list sparse and its Effort row
  // hidden until then. The session's host already probed the same harness
  // for the new-chat picker — ride those cached rows (same ids the launch
  // accepts, ~90ms warm) until the runner's per-session catalog lands;
  // the runner truth replaces them the moment it arrives. Must stay above
  // the hydration early-returns below (hook order).
  const fallbackPickerKind = modelPickerKindForConv({
    labels: activeSession ? (activeSession.labels ?? {}) : (activeConv?.labels ?? {}),
    harness: activeSession?.harness ?? null,
  });
  const hostProbeHarness =
    fallbackPickerKind === "codex"
      ? "codex-native"
      : fallbackPickerKind === "claude"
        ? "claude-native"
        : fallbackPickerKind === "devin"
          ? "devin-native"
          : null;
  const { data: hostProbeOptions } = useHostModelOptions(
    activeSession?.hostId ?? null,
    hostProbeHarness ?? "",
    !activeSession?.inferenceConfigured &&
      hostProbeHarness !== null &&
      sessionModelOptions.length === 0,
  );
  // A launching sandbox has no host to probe until it is bound, so fall back to
  // its provider's preview for the harnesses sandboxes run.
  const sandboxPreviewHarness =
    fallbackPickerKind === "claude"
      ? "claude-native"
      : fallbackPickerKind === "codex"
        ? "codex-native"
        : fallbackPickerKind === "pi"
          ? "pi-native"
          : null;
  const sandboxPreviewOptions = useSandboxLaunchModelOptions(
    sandboxStatus,
    activeSession?.hostId ?? null,
    sandboxPreviewHarness,
    activeSession?.agentId ?? null,
    !activeSession?.inferenceConfigured &&
      sandboxPreviewHarness !== null &&
      sessionModelOptions.length === 0,
  );
  const preLaunchOptions =
    hostProbeOptions != null && hostProbeOptions.length > 0
      ? hostProbeOptions
      : sandboxPreviewOptions;
  // Keep the store's array reference unless pre-launch rows exist: a fresh []
  // would re-render every options consumer on each streaming/liveness tick.
  const codexModelOptions =
    !activeSession?.inferenceConfigured &&
    sessionModelOptions.length === 0 &&
    preLaunchOptions != null &&
    preLaunchOptions.length > 0
      ? preLaunchOptions
      : sessionModelOptions;
  const modelsFromLaunchPreview =
    sandboxPreviewOptions !== undefined && codexModelOptions === sandboxPreviewOptions;

  // The session is unreachable and a message can't wake it: the host is
  // offline (host-bound) or it isn't host-bound and the runner is down.
  // `runner_asleep` is deliberately NOT here — there the host relaunches
  // the runner on the next message, so the send must go through.
  // An in-flight managed-sandbox launch also looks unreachable to
  // liveness (no host bound yet) but is the opposite: the server parks
  // the next message on the launch rendezvous and forwards it once the
  // sandbox is up, so the send must go through. A FAILED launch keeps
  // normal unreachable handling.
  const isUnreachable =
    !sandboxLaunching && (liveness.kind === "host_offline" || liveness.kind === "local_stranded");

  // Sub-agent (child) sessions aren't returned by the sidebar list, so
  // ``activeConv`` is null for them — the snapshot (fetched above as
  // ``activeSession``) is the only place we can learn the user's
  // effective permission level for a child.
  const permissionLevel = derivePermissionLevel(
    activeSession,
    sessionLoading,
    activeConv,
    urlConvId,
    sidebarLoaded,
  );
  const nativeChildWrapper =
    activeSession?.labels?.["triune.wrapper"] ?? activeConv?.labels?.["triune.wrapper"];
  const isNativeChild =
    nativeChildWrapper === "codex-native-ui-subagent" ||
    nativeChildWrapper === "claude-code-native-ui-subagent";
  const nativeControls = useNativeChildCapabilities(
    isNativeChild ? sessionConvId : null,
    visible,
    activeSession?.nativeChildCapabilities,
  );
  const nativeCapabilities = nativeControls.data ?? activeSession?.nativeChildCapabilities;
  const reconnectHostId = activeSession?.hostId ?? activeConv?.host_id ?? null;
  const { reconnect, dialogOpen, setDialogOpen, localReconnect } = useSessionReconnect({
    sessionId: urlConvId ?? null,
    hostId: reconnectHostId,
    isOwner: isOwnerLevel(permissionLevel),
  });

  const onSend = useCallback(
    (
      text: string,
      files?: File[],
      replyDraft?: StoredReplyDraft,
      sourceDraftRevision?: string,
    ): void | Promise<boolean> => {
      if (!agentId) return Promise.resolve(false);
      // No server session yet (still creating) — nothing to POST to.
      if (isTempConvId(urlConvId)) return Promise.resolve(false);
      // An unbound coding clone (fork-source label) needs a directory before
      // it can run: open the picker and stash this message to replay after
      // the bind. Pin the prompt to THIS session so it replays here, never
      // into a session the user may switch to first; carry any attachments
      // so the replay sends the same payload.
      if (
        urlConvId &&
        !isNativeChild &&
        runnerOnline === false &&
        (isUnboundFork || canResumeOnLocalHost)
      ) {
        setPendingResumePrompt({ sessionId: urlConvId, text, files: files ?? [], replyDraft });
        setResumeDirDialogOpen(true);
        return;
      }
      // Recover the unreachable host before dispatching another turn.
      if (urlConvId && !isNativeChild && isUnreachable) {
        void reconnect();
        return Promise.resolve(false);
      }
      // Queue instead of POSTing now (see shouldQueueSend). enqueueMessage flushes
      // FIFO immediately when genuinely idle, so nothing stalls. With the
      // always-steer preference on, a mid-turn follow-up skips the queue and is
      // POSTed now instead.
      const chat = useChatStore.getState();
      // A codex /side command opens its own side chat off the parent thread, so
      // it must POST now even mid-turn rather than park in the queue (see the
      // matching gate in the store's send()). Only the native-fork harness
      // routes /side through send; generic /side is intercepted in the composer.
      const opensSideChat =
        usesNativeSideChatFork(chat.sessionHarness) && isSideChatCommand(text.trim());
      const snapshot = queryClient.getQueryData<Session>(["session", chat.conversationId]);
      if (
        shouldQueueSend(
          chat.conversationId,
          chat.status,
          queueBlockedBySnapshot(chat, snapshot) ? "running" : chat.sessionStatus,
          chat.queuedMessages,
          nativeCapabilities?.can_steer ?? readAlwaysSteer(),
          opensSideChat,
          holdsInitialDraft(chat),
        )
      ) {
        // A local backup can finish before the server upload. The composer clears
        // only the unchanged submission when either owner confirms it.
        return new Promise<boolean>((resolve, reject) => {
          const admitted = () => resolve(true);
          const delivery = chat.enqueueMessage(
            text,
            files,
            replyDraft,
            undefined,
            admitted,
            sourceDraftRevision,
          );
          if (delivery) void delivery.then(resolve, reject);
          else resolve(false);
        });
      }
      const requestedFollowup =
        !opensSideChat && (chat.status === "streaming" || chat.sessionStatus === "running");
      return new Promise<boolean>((resolve, reject) => {
        const delivery = chat.send(text, agentId, files, {
          sourceDraftRevision,
          onAdmitted: () => resolve(true),
          onAccepted: () => {
            resolve(true);
            if (requestedFollowup) toast.info("Follow-up accepted by server");
          },
          onQueued: () => resolve(true),
          replyDraft,
          ...(nativeCapabilities?.can_steer
            ? {
                nativeChildAction: "steer",
                nativeChildTurnId: nativeCapabilities.active_turn_id ?? undefined,
              }
            : {}),
          onConversationCreated: (newId) => {
            // Eager URL update: the moment the server tells us this
            // conversation's id, promote `/` → `/c/:newId`. Replace (not
            // push) so the back button takes the user wherever they came
            // from rather than to a stale `/`.
            navigate(`/c/${newId}`, { replace: true });
          },
        });
        void delivery.then(() => {
          if (embedded?.subchat && urlConvId)
            void queryClient.invalidateQueries({ queryKey: ["session", urlConvId] });
          resolve(false);
        }, reject);
      });
    },
    [
      agentId,
      urlConvId,
      runnerOnline,
      isUnboundFork,
      canResumeOnLocalHost,
      isNativeChild,
      nativeCapabilities?.can_steer,
      nativeCapabilities?.active_turn_id,
      embedded,
      queryClient,
      isUnreachable,
      reconnect,
      navigate,
      useChatStore,
    ],
  );

  const onSendSlashCommand = useCallback(
    (name: string, args: string) => {
      if (!agentId) return;
      // Slash commands aren't replayed (an edge), but still route an unbound
      // coding clone to the directory picker so it isn't a dead end.
      if (urlConvId && runnerOnline === false && (isUnboundFork || canResumeOnLocalHost)) {
        setResumeDirDialogOpen(true);
        return;
      }
      if (urlConvId && isUnreachable) {
        void reconnect();
        return;
      }
      void useChatStore.getState().sendSlashCommand(name, args, agentId, {
        onConversationCreated: (newId) => {
          navigate(`/c/${newId}`, { replace: true });
        },
      });
    },
    [
      agentId,
      urlConvId,
      runnerOnline,
      isUnboundFork,
      canResumeOnLocalHost,
      isUnreachable,
      reconnect,
      navigate,
      useChatStore,
    ],
  );

  const onStop = useCallback(() => {
    const model = useChatStore.getState();
    if (embedded?.readOnlyReason) return;
    void model.stop(
      urlConvId,
      Boolean(embedded?.subchat && usesNativeSideChatFork(model.sessionHarness)),
    );
  }, [useChatStore, embedded, urlConvId]);

  // A client-only conversation has no server session to POST to yet. Keep the
  // composer editable so the user can draft the next message during creation,
  // but gate submission until the temp id is promoted below.
  const sendDisabledReason = isTempConvId(urlConvId) ? "Starting the session…" : null;
  const structuralReadOnlyReason = readOnlyReasonForSessionLabels(
    activeSession,
    activeConv,
    nativeCapabilities,
  );
  const readOnlyReason =
    embedded?.readOnlyReason ??
    (isNativeChild &&
    nativeControls.isError &&
    !(activeSession?.labels?.["triune.closed"] === "true")
      ? "This sub-agent's controls are unavailable; its history remains readable"
      : structuralReadOnlyReason);
  // Once present, the live session snapshot is authoritative. Memoized so the
  // derived props it feeds (modelPickerKind, effortLevels, wrapperLabel) keep a
  // stable identity across the switch's re-render burst.
  const capabilitySource = useMemo(() => {
    if (activeSession)
      return {
        labels: activeSession.labels ?? {},
        harness: activeSession.harness,
        inferenceConfigured: activeSession.inferenceConfigured,
        parentSessionId: activeSession.parentSessionId ?? null,
      };
    // Keep the seeded native identity through the temp-to-real ID handoff,
    // until the session snapshot can supply its wrapper label and harness.
    if (
      isTempConvId(urlConvId) ||
      (composerSessionModelSeeded && activeConversationId === urlConvId)
    ) {
      const nativeAgent = nativeCodingAgentForHarness(composerSessionHarness);
      const seededLabels: Record<string, string | null> = nativeAgent
        ? { [WRAPPER_LABEL_KEY]: nativeAgent.wrapperLabel }
        : {};
      return {
        labels: seededLabels,
        harness: composerSessionHarness,
        parentSessionId: null,
      };
    }
    return { labels: activeConv?.labels ?? {}, harness: null, parentSessionId: null };
  }, [
    activeSession,
    activeConv,
    urlConvId,
    composerSessionHarness,
    composerSessionModelSeeded,
    activeConversationId,
  ]);
  const modelPickerKind = modelPickerKindForConv(capabilitySource, codexModelOptions);
  // Use the same source as the checked row. Only Claude and Codex report
  // a separate live model that takes precedence over the requested override.
  const effortModel =
    modelPickerKind === "claude" || modelPickerKind === "codex"
      ? (llmModel ?? sessionModelOverrideForEffort)
      : (sessionModelOverrideForEffort ?? llmModel);
  const harnessEffortFamilies = useHarnessEffortFamilies();
  // Declared effort family for a non-native harness (claude-sdk, codex, …), whose
  // effort rides ``reasoning_effort`` into the SDK executor. Native harnesses keep
  // their label-driven ladders, so a label-less native row never reads this.
  const sdkEffortFamily =
    capabilitySource.harness && !nativeCodingAgentForHarness(capabilitySource.harness)
      ? (harnessEffortFamilies[capabilitySource.harness] ?? null)
      : null;
  const effortLevels = useMemo(
    () => effortLevelsForConv(capabilitySource, codexModelOptions, effortModel, sdkEffortFamily),
    [capabilitySource, codexModelOptions, effortModel, sdkEffortFamily],
  );
  const showEffort =
    effortLevels.length > 0 &&
    supportsEffortControl({ ...capabilitySource, codexModelOptions }, sdkEffortFamily);

  // When inside a session, only show the bound agent — the session is
  // tied 1:1 to its runner and can't be reassigned. Show all agents on
  // `/` (no active session) so the picker still works for future CLI-
  // started sessions.
  // Prefer the full agent object (with mcp_servers) from the session
  // endpoint when viewing a conversation. Fall back to the sessions-
  // derived list for the `/` (no session) picker view.
  const visibleAgents = useMemo(
    () =>
      boundAgentId
        ? boundAgentBySession
          ? [boundAgentBySession]
          : boundAgentName
            ? [{ id: boundAgentId, name: boundAgentName } as Agent]
            : agents?.filter((a) => a.id === boundAgentId)
        : agents,
    [boundAgentId, boundAgentBySession, boundAgentName, agents],
  );

  const onShowReconnectHelp = useCallback(() => {
    // Unbound sessions need a directory; a bound local host can reconnect directly.
    if (isUnboundFork || canResumeOnLocalHost) setResumeDirDialogOpen(true);
    else void reconnect();
  }, [isUnboundFork, canResumeOnLocalHost, reconnect]);

  const newSessionProjectId =
    activeConv?.project_id !== undefined ? activeConv.project_id : activeSession?.projectId;
  const newSessionProjectLabel = (activeConv?.labels ?? activeSession?.labels)?.[PROJECT_LABEL_KEY];
  const openNewSession = useCallback(async () => {
    try {
      const projectName = newSessionProjectId
        ? (await getProject(newSessionProjectId)).name
        : newSessionProjectLabel;
      navigate(projectName ? `/?project=${encodeURIComponent(projectName)}` : "/");
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        navigate("/");
        return;
      }
      toast.error("Couldn't open a new session in this project. Please try again.");
    }
  }, [newSessionProjectId, newSessionProjectLabel, navigate]);

  useDiscardComposerFocus(urlConvId, Boolean(conversationLoadError));

  if (conversationLoadError)
    return <ConversationLoadError conversationId={urlConvId} error={conversationLoadError} />;

  const mainAgent = (
    <MainAgentSurface
      readTimestamp={readTimestamp}
      branch={activeSession?.branch}
      hideInheritedHistory={
        embedded?.subchat || shouldHideSubchatHistory(activeSession?.labels, activeSession?.branch)
      }
      conversationId={urlConvId ?? null}
      terminalOnlySideChat={isTerminalOnlyCodexSideChat(
        activeSession?.labels ?? activeConv?.labels,
      )}
      status={status}
      isWorking={isWorking}
      showsWorking={showsWorking}
      conversationActivity={activeConv?.activity}
      runnerOnline={runnerOnline}
      lastTaskError={failedSessionLastError(activeSession)}
      liveness={liveness}
      agentsError={agentsError}
      disabled={!agentId || agentsError !== null}
      canSteer={nativeCapabilities?.can_steer}
      onSend={onSend}
      onNewSession={openNewSession}
      onSendSlashCommand={onSendSlashCommand}
      onStop={onStop}
      onShowReconnectHelp={onShowReconnectHelp}
      agents={visibleAgents}
      selectedAgentId={agentId}
      hasMoreHistory={hasMoreHistory}
      loadingMoreHistory={loadingMoreHistory}
      permissionLevel={permissionLevel}
      readOnlyReason={readOnlyReason}
      sendDisabledReason={sendDisabledReason}
      effortLevels={effortLevels}
      showEffort={showEffort}
      showModels={modelPickerKind !== null}
      modelPickerKind={modelPickerKind}
      codexModelOptions={codexModelOptions}
      inferenceConfigured={activeSession?.inferenceConfigured}
      inferenceError={activeSession?.inferenceError}
      modelsFromLaunchPreview={modelsFromLaunchPreview}
      modelLabelOptions={sessionModelOptions}
      showCodexPlanMode={shouldShowCodexPlanModeControl(capabilitySource)}
      showClaudePermissionMode={shouldShowPermissionModeControl(capabilitySource)}
      showCodexApprovalMode={shouldShowCodexApprovalModeControl(capabilitySource)}
      showGoalControl={shouldShowGoalControl(capabilitySource)}
      showClaudeGoalControl={shouldShowPollyClaudeGoalControl(activeSession)}
      showPollyCodexGoalControl={shouldShowPollyCodexGoalControl(activeSession)}
      costRoutingEligible={costRoutingEligible}
      subagentRoutingEligible={subagentRoutingEligible}
      subAgentLabel={subAgentLabel}
      wrapperLabel={capabilitySource.labels[WRAPPER_LABEL_KEY] ?? null}
    />
  );

  // Pick the reconnect dialog's state from the session's host binding, not
  // from liveness: the dialog opens both from an unreachable send AND from the
  // composer's host badge, which offers reconnect whenever the host tunnel is
  // down — including states liveness still calls reachable (a runner that
  // outlived its host). A host-bound session always reconnects via
  // `triune host`; only an unbound one relaunches locally. Ownership gates
  // the host command — a non-owner can't reach that machine.
  const hostBound = !!(activeSession?.hostId ?? activeConv?.host_id);
  const reconnectState = hostBound ? "host_offline" : "local_stranded";
  const reconnectIsOwner = isOwnerLevel(permissionLevel);

  return (
    <SessionSharedContext.Provider value={isSessionShared}>
      <SessionLayout mainAgent={mainAgent} />
      <ReconnectSessionDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        localReconnect={localReconnect}
        conversationId={urlConvId}
        serverUrl={getCliServerUrl()}
        wrapper={activeConv?.labels?.["triune.wrapper"]}
        harness={activeSession?.harness}
        state={reconnectState}
        isOwner={reconnectIsOwner}
        // Source prefill for the Clone tab's fork form. Mirrors AppShell's
        // ForkSessionDialog wiring; the title additionally falls back to the
        // sidebar row, which ChatPage has at hand.
        sourceTitle={activeConv?.title ?? activeSession?.title}
        sourceWorkspace={activeSession?.workspace}
        sourceHostId={activeSession?.hostId}
        sourceGitBranch={activeSession?.gitBranch}
      />
      {((isUnboundFork && forkSourceId) || canResumeOnLocalHost) && (
        <ResumeWithDirectoryDialog
          open={resumeDirDialogOpen}
          onOpenChange={setResumeDirDialogOpen}
          sessionId={urlConvId}
          // Fork clone prefills from its source; a host-less session has none
          // and prefills from its own recorded host/workspace/branch instead.
          sourceSessionId={isUnboundFork ? forkSourceId : null}
          prefill={{
            hostId: activeSession?.hostId ?? null,
            workspace: activeSession?.workspace ?? null,
            gitBranch: activeSession?.gitBranch ?? null,
          }}
          serverUrl={getCliServerUrl()}
          wrapper={activeConv?.labels?.["triune.wrapper"]}
          harness={activeSession?.harness}
        />
      )}
    </SessionSharedContext.Provider>
  );
});

interface SessionLayoutProps {
  mainAgent: React.ReactNode;
}

/**
 * Inside a conversation: wraps the chat surface. The terminals panel
 * and right rail are managed by AppShell and rendered outside this
 * component as flex siblings.
 *
 * The embedded browser pane is NOT here — it lives as the "Browser"
 * tab inside the right Workspace rail (WorkspacePanel), so it never floats as a
 * mid-page column.
 */
function SessionLayout({ mainAgent }: SessionLayoutProps) {
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* `relative`: positions MainAgentSurface's persistent terminal overlay
          and the composer's file-drop overlay (both absolute inset-0) against
          the main column. */}
      <div data-chat-surface className="relative flex min-w-0 flex-1 flex-col">
        {mainAgent}
      </div>
    </div>
  );
}

interface MainAgentSurfaceProps {
  readTimestamp?: number;
  branch?: Session["branch"];
  hideInheritedHistory?: boolean;
  onNewSession: () => void;
  /**
   * Active conversation id, or null when on the landing page. Forwarded
   * to MainTerminalView so the inline terminal can target the right
   * session in terminal-first mode.
   */
  conversationId: string | null;
  status: "idle" | "streaming";
  /** Local stream OR cross-client `session.status: running`. Gates the
   *  composer's Stop/Interrupt button — the parent's OWN turn only. */
  isWorking: boolean;
  /** Display-only main-chat indicator after elicitation/offline gates.
   *  Never includes child-session activity and never gates Stop/Interrupt. */
  showsWorking: boolean;
  conversationActivity?: SessionActivity;
  terminalOnlySideChat: boolean;
  /**
   * Strict runner-tunnel liveness. The terminal view remains selectable when
   * this is false and uses it to show the stopped-harness resume state.
   */
  runnerOnline: boolean | undefined;
  /** Active session's last task error when it has failed; forwarded to MainTerminalView so the stopped-terminal state shows why. */
  lastTaskError?: Session["lastTaskError"];
  /** Derived open-session liveness — drives the reconnect hint/banner. */
  liveness: SessionLiveness;
  agentsError: unknown;
  disabled: boolean;
  canSteer?: boolean;
  onSend: (
    text: string,
    files?: File[],
    replyDraft?: StoredReplyDraft,
    sourceDraftRevision?: string,
  ) => void | Promise<boolean>;
  /**
   * Invoke a skill via the `slash_command` event path. Gated off inside
   * `MainAgentSurface` for terminal-first (native) sessions, where `/skill`
   * is sent as plaintext for the vendor TUI to handle. See
   * `ComposerProps.onSendSlashCommand`.
   */
  onSendSlashCommand?: (name: string, args: string) => void;
  onStop: () => void;
  onShowReconnectHelp: () => void;
  agents: Agent[] | undefined;
  selectedAgentId: string | null;
  /** Whether older messages exist that haven't been loaded yet. */
  hasMoreHistory: boolean;
  /** Whether a load-more fetch is currently in flight. */
  loadingMoreHistory: boolean;
  permissionLevel: number | null;
  /** Forces composer read-only with the given placeholder when non-null. See ``ComposerProps.readOnlyReason``. */
  readOnlyReason: string | null;
  /** Keeps drafting enabled while temporarily blocking submission. */
  sendDisabledReason: string | null;
  effortLevels: readonly string[];
  /** Show effort controls. */
  showEffort: boolean;
  /** Whether the picker dropdown should include a Models section. */
  showModels: boolean;
  /** Native model picker family, when present. */
  modelPickerKind: NativeModelPickerKind | null;
  /** Runner-owned model picker rows for native sessions. */
  codexModelOptions: readonly NativeModelOption[];
  inferenceConfigured?: boolean;
  inferenceError?: string | null;
  /** The rows are a launching sandbox's preview, so a pick has no runner to confirm it. */
  modelsFromLaunchPreview?: boolean;
  /** Session catalog for display labels; host-probe rows remain menu-only. */
  modelLabelOptions?: readonly NativeModelOption[];
  /** Show the Codex Plan-mode toggle. */
  showCodexPlanMode: boolean;
  showClaudePermissionMode?: boolean;
  showCodexApprovalMode?: boolean;
  /** Show the session Goal control. */
  showGoalControl?: boolean;
  /** Show Polly's Claude SDK command-backed Goal control. */
  showClaudeGoalControl?: boolean;
  /** Show Polly's Codex command-backed Goal control. */
  showPollyCodexGoalControl?: boolean;
  /** Session passes `isCostRoutingSession` (polly orchestrator, not a child). */
  costRoutingEligible: boolean;
  /** Session passes `isSubagentRoutingSession` (top-level, native Claude/Codex or non-native). */
  subagentRoutingEligible: boolean;
  /**
   * Sub-agent instance label when the active session is a child, e.g.
   * ``"check-account-eligibility"``; ``null`` for top-level sessions.
   * Names the recipient in the idle composer placeholder.
   */
  subAgentLabel: string | null;
  /** The session's ``triune.wrapper`` label; see ``ComposerProps``. */
  wrapperLabel: string | null;
}

/**
 * The failure cause to surface on a session's terminal/stopped UI, or null.
 * Only a failed session exposes it, mirroring the chat error pill; a stale
 * error left on a session that has since recovered stays hidden.
 */
export function failedSessionLastError(
  session: Pick<Session, "status" | "lastTaskError"> | null | undefined,
): Session["lastTaskError"] | null {
  return session?.status === "failed" ? (session.lastTaskError ?? null) : null;
}

/**
 * Whether terminal-first sessions should replace chat with the inline
 * terminal surface. Runner health is intentionally ignored: an offline
 * stopped/resumable session still needs the empty terminal page so the
 * user can resume from there.
 */
export function shouldShowTerminalSurface(
  conversationId: string | null,
  terminalFirst:
    | {
        isTerminalFirst: boolean;
        view: "chat" | "terminal";
      }
    | null
    | undefined,
  _runnerOnline: boolean | undefined,
): boolean {
  return (
    !!conversationId && terminalFirst?.isTerminalFirst === true && terminalFirst.view === "terminal"
  );
}

/**
 * Whether the terminal surface should be MOUNTED (kept alive), as opposed
 * to shown. Broader than {@link shouldShowTerminalSurface}: once a
 * terminal is reachable, the surface mounts hidden behind the chat view
 * so the WS attach pre-warms in the background and survives Chat/Terminal
 * flips — making both the first open and every return near-instant. With
 * no reachable terminal the surface still mounts while the view is open
 * (it owns the "No terminals available" / reconnect states), but a hidden
 * mount would just dial a dead runner, so it stays unmounted.
 */
export function shouldMountTerminalSurface(
  conversationId: string | null,
  terminalFirst:
    | {
        isTerminalFirst: boolean;
        view: "chat" | "terminal";
        terminalsAvailable: boolean;
      }
    | null
    | undefined,
): boolean {
  if (!conversationId || terminalFirst?.isTerminalFirst !== true) return false;
  return terminalFirst.view === "terminal" || terminalFirst.terminalsAvailable;
}

/**
 * One recently-viewed terminal-first session whose terminal surface stays
 * mounted (hidden) after navigating away, so switching back re-reveals a
 * live attach instead of re-dialing. ``readOnly`` is snapshotted from the
 * session's own permission level while it was active — the current
 * session's permissions must never leak onto a warm background surface.
 */
export interface WarmTerminalEntry {
  conversationId: string;
  readOnly: boolean;
}

/**
 * How many sessions' terminal surfaces stay warm at once (the active one
 * included). Each warm surface holds a WebSocket + a runner-side
 * tmux control client, a WebGL context (browsers cap those per page; losing
 * one falls back to xterm's DOM renderer), and keeps parsing any output
 * its TUI streams while hidden — so the cache is bounded rather than
 * unbounded, but sized to cover a working set of sessions, not just a
 * pair. Idle shells cost ~nothing in the background; the practical
 * ceiling is many simultaneously *busy* TUIs.
 */
export const MAX_WARM_TERMINAL_SURFACES = 8;

/**
 * LRU update for the warm terminal-surface cache: move (or insert)
 * *conversationId* at the most-recent end with the given *readOnly*
 * snapshot, evicting the least-recent entry past
 * {@link MAX_WARM_TERMINAL_SURFACES}. Pure — exported for direct unit
 * testing.
 */
export function updateWarmTerminalSurfaces(
  prev: WarmTerminalEntry[],
  conversationId: string,
  readOnly: boolean,
): WarmTerminalEntry[] {
  const rest = prev.filter((e) => e.conversationId !== conversationId);
  return [...rest, { conversationId, readOnly }].slice(-MAX_WARM_TERMINAL_SURFACES);
}

/**
 * The conversation scroll surface + composer — the content of the
 * "Main Agent" tab (and also the standalone view on `/`).
 *
 * In terminal-first sessions, when the header switcher is set to
 * Terminal, the conversation + composer are replaced by an inline
 * `MainTerminalView`. The switcher itself stays visible (in the header,
 * see ViewModeToggle) so the user can flip back to Chat.
 */
const MainAgentSurface = memo(function MainAgentSurfaceImpl({
  readTimestamp,
  branch,
  hideInheritedHistory,
  conversationId,
  status,
  isWorking,
  showsWorking,
  conversationActivity,
  terminalOnlySideChat,
  runnerOnline,
  lastTaskError,
  liveness,
  agentsError,
  disabled,
  onSend,
  canSteer,
  onSendSlashCommand,
  onNewSession,
  onStop,
  onShowReconnectHelp,
  agents,
  selectedAgentId,
  hasMoreHistory,
  loadingMoreHistory,
  permissionLevel,
  readOnlyReason,
  sendDisabledReason,
  effortLevels,
  showEffort,
  showModels,
  modelPickerKind,
  codexModelOptions,
  inferenceConfigured,
  inferenceError,
  modelsFromLaunchPreview,
  modelLabelOptions,
  showCodexPlanMode,
  showClaudePermissionMode = false,
  showCodexApprovalMode = false,
  showGoalControl = false,
  showClaudeGoalControl = false,
  showPollyCodexGoalControl = false,
  costRoutingEligible,
  subagentRoutingEligible,
  subAgentLabel,
  wrapperLabel,
}: MainAgentSurfaceProps) {
  const useChatStore = useConversationChatStore();
  const visible = useConversationChatVisible();
  const focused = useConversationChatFocused();
  const terminalFirst = useTerminalFirst();
  const embedded = useContext(EmbeddedChatContext);
  // Streaming-hot subscriptions and the bubble pipeline live in <Transcript>.
  // The turn rail is a hover minimap with no mobile affordance (CSS-hidden
  // under `md`). Gate its MOUNT — not just its visibility — on the viewport so
  // mobile never mounts observers and history listeners for a rail it can't see.
  const isMobileViewport = useIsMobileViewport();
  // Mirrors ChatPage's `sandboxLaunching`: while the managed-sandbox
  // launch runs, the composer must stay sendable — the server parks
  // the message on the launch rendezvous — even though liveness reads
  // the not-yet-host-bound session as stranded.
  const sandboxStatus = useChatStore((s) => s.sandboxStatus);
  const sandboxLaunching = sandboxStatus !== null && sandboxStatus.stage !== "failed";
  // Render the inline terminal whenever the user has opted in via the
  // connection pill. The terminal surface owns its no-terminal state,
  // including stopped/resumable sessions, and the connection indicator
  // remains below it for offline sessions.
  const showTerminal = shouldShowTerminalSurface(conversationId, terminalFirst, runnerOnline);
  useMarkConversationSeen(conversationId ?? undefined, readTimestamp, visible && !showTerminal);
  useDiscardComposerFocus(
    conversationId,
    showTerminal || isComposerReadOnly(permissionLevel, readOnlyReason, sendDisabledReason),
  );
  const contextSearch = useContextSearch();
  const searchTarget = contextSearch?.highlightTarget;
  const appliedSearchRequest = useRef<string | null>(null);
  useEffect(() => {
    if (!searchTarget || searchTarget.conversationId !== conversationId) return;
    const key = `${conversationId}:${searchTarget.requestId}:${searchTarget.itemId}:${searchTarget.range.start}`;
    if (appliedSearchRequest.current === key) return;
    appliedSearchRequest.current = key;
    if (terminalFirst?.isTerminalFirst && terminalFirst.view === "terminal")
      terminalFirst.setView("chat");
  }, [conversationId, searchTarget, terminalFirst]);

  // All hook calls below must run on every render regardless of
  // `showTerminal` — Rules of Hooks. The single return at the bottom
  // renders the persistent terminal overlay and, when the terminal view
  // is closed, the chat surface beside it.
  //
  // The bubble pipeline (buildBubbles, the turn rail, elicitation floats,
  // the working indicator) and its streaming-hot store subscriptions live in
  // `<Transcript>` — the only subtree that re-renders per SSE frame. This
  // surface subscribes to nothing hot, so the composer and chrome below bail
  // out of streaming-frame re-renders.

  const composerRef = useRef<ComposerHandle>(null);
  // Cold selector (harness rarely changes) — gates the selection popup's "Ask
  // in side chat" action to harnesses that support side chat.
  const selectionSessionHarness = useChatStore((s) => s.sessionHarness);

  // Ref forwarded to SelectionPopup to scope selection detection to the
  // conversation area, preventing selections in the composer from triggering
  // the popup. Mirrored into state (`containerEl`) so JumpToTopButton — which
  // renders inside this wrapper, outside the mask-faded scroll viewport — can
  // attach its hover listeners to the wrapper (the common ancestor of both the
  // scroll area and the pill, so moving the cursor onto the pill keeps it live).
  const conversationRef = useRef<HTMLElement | null>(null);
  const [containerEl, setContainerEl] = useState<HTMLElement | null>(null);
  const setConversationEl = useCallback((el: HTMLDivElement | null) => {
    conversationRef.current = el;
    setContainerEl(el);
  }, []);
  const [terminalSurfaceEl, setTerminalSurfaceEl] = useState<HTMLElement | null>(null);
  // True only while the chat/terminal surface is the frontmost thing on screen.
  // Drives both native overlays so neither floats over an opened drawer.
  const surfaceFrontmost = useSurfaceFrontmost(
    showTerminal ? terminalSurfaceEl : containerEl,
    !!conversationId && visible,
  );
  useEffect(() => {
    if (!isIOSShell() || !focused) return;
    setNativeServerSwitcherHidden(serverSwitcherHiddenForSurface(surfaceFrontmost));
  }, [surfaceFrontmost, focused]);
  useEffect(() => {
    if (!isIOSShell() || !focused) return;
    return () => setNativeServerSwitcherHidden(true);
  }, [focused]);
  // The conversation's scroll container + the StickToBottom controls needed to
  // override its bottom-lock, lifted out of the context by
  // ConversationScrollRefBridge so the pinned-but-unmasked JumpToTopButton can
  // read and drive the scroll.
  const [scroller, setScroller] = useState<ConversationScroller | null>(null);
  // While the iOS edge-swipe is driving the sidebar drawer, make the transcript
  // ignore the finger so it doesn't scroll along with the drag. On iOS the page
  // is viewport-locked, so the transcript scrolls as an inner overflow:auto
  // element (`scroller.el`) that the native shell can't reach via
  // webView.scrollView — it has to be frozen here in the DOM. The native drag
  // stream marks when a drag is live; for its duration the scroller stops
  // responding to touch (pointer-events:none), its overflow is locked, and its
  // scroll offset is pinned so neither a finger-drag nor leftover momentum can
  // move it. Everything is restored when the drag settles (open/close).
  useEffect(() => {
    const el = scroller?.el;
    if (!el) return;
    let frozenTop: number | null = null;
    const pin = () => {
      if (frozenTop != null) el.scrollTop = frozenTop;
    };
    const freeze = () => {
      if (frozenTop != null) return;
      frozenTop = el.scrollTop;
      el.style.pointerEvents = "none";
      el.style.overflowY = "hidden";
      el.addEventListener("scroll", pin);
    };
    const thaw = () => {
      if (frozenTop == null) return;
      el.removeEventListener("scroll", pin);
      el.style.pointerEvents = "";
      el.style.overflowY = "auto";
      frozenTop = null;
    };
    const unsubscribe = onNativeSidebarDrag((phase) => {
      if (phase === "begin" || phase === "move") freeze();
      else thaw();
    });
    return () => {
      unsubscribe();
      thaw();
    };
  }, [scroller]);
  const isTerminalFirst = terminalFirst?.isTerminalFirst === true;
  const isNativeWrapper = terminalFirst?.isNativeWrapper === true;
  const handleSendSlashCommand = isNativeWrapper ? undefined : onSendSlashCommand;
  // Pre-warm terminal attaches across Chat/Terminal flips and session switches.
  // Hidden overlays retain layout so FitAddon geometry stays stable; the chat
  // surface unmounts while Terminal is shown.
  const mountTerminal = shouldMountTerminalSurface(conversationId, terminalFirst);
  // Non-owners attach read-only: a shared PTY can't attribute input
  // per-user, so only the owner may type. They drive the agent via the
  // composer instead. Server enforces this too.
  const terminalReadOnly = !isOwnerLevel(permissionLevel);
  const [warmTerminals, setWarmTerminals] = useState<WarmTerminalEntry[]>([]);
  useEffect(() => {
    if (!mountTerminal || !conversationId) return;
    setWarmTerminals((prev) => updateWarmTerminalSurfaces(prev, conversationId, terminalReadOnly));
  }, [mountTerminal, conversationId, terminalReadOnly]);
  // Derive from warmTerminals only — the effect above adds the active session
  // after the first paint, so xterm (a lazy chunk) never loads on the initial
  // render. Previously the active session was included here same-commit to
  // avoid the one-frame delay; that optimization is removed so the terminal
  // chunk defers until after first paint. Returning to an already-warm
  // background session is still same-commit (it's already in warmTerminals).
  const renderedTerminals = warmTerminals;
  const handleTerminalResume = useCallback(async () => {
    if (!conversationId) throw new Error("Session is not available");
    if (liveness.kind === "host_offline" || liveness.kind === "local_stranded") {
      onShowReconnectHelp();
      return;
    }
    const result = await retrySession(conversationId);
    if (!result.recovered) {
      throw new Error("The session is already connected; no recovery was performed");
    }
  }, [conversationId, liveness.kind, onShowReconnectHelp]);
  const terminalSurfaces = renderedTerminals.map((entry) => {
    const isActive = mountTerminal && entry.conversationId === conversationId;
    const isShown = isActive && showTerminal;
    return (
      <div
        key={entry.conversationId}
        // xterm's .visible scrollbar overrides inherited visibility. Opacity
        // hides the entire subtree without disturbing its layout or connection.
        className={cn("absolute inset-0 flex flex-col", !isShown && "invisible opacity-0")}
        aria-hidden={!isShown}
      >
        <MainTerminalView
          conversationId={entry.conversationId}
          initialTerminalKey={isActive ? terminalFirst?.terminalViewKey : null}
          visible={isShown && visible}
          runnerOnline={isActive ? runnerOnline : undefined}
          lastTaskError={isActive ? lastTaskError : undefined}
          onResume={isActive ? handleTerminalResume : undefined}
          sandboxOffline={isActive && liveness.kind === "host_asleep"}
          onSurfaceElement={isActive ? setTerminalSurfaceEl : undefined}
          readOnly={entry.readOnly}
          splittable
        />
        {isShown && (
          <ConnectionIndicator liveness={liveness} onShowReconnectHelp={onShowReconnectHelp} />
        )}
      </div>
    );
  });

  // Single return so both surfaces keep stable fragment positions across
  // view flips — an early return would change the tree shape and remount
  // the terminal overlays, disposing the live attaches they exist to
  // preserve. The chat surface still unmounts entirely while the
  // terminal is shown (a heavy transcript shouldn't render behind it).
  return (
    <>
      <MessageLinkChatView conversationId={conversationId} />
      {terminalSurfaces}
      {!showTerminal && (
        <>
          {/* The scrolling transcript column owns every streaming-hot store
          subscription and the bubble pipeline, so an SSE frame re-renders it
          alone — this surface's composer and chrome below bail out. */}
          <ChatImageGalleryProvider conversationId={conversationId}>
            <Transcript
              recoveryDisabled={isComposerReadOnly(
                permissionLevel,
                readOnlyReason,
                sendDisabledReason,
              )}
              branch={branch}
              hideInheritedHistory={hideInheritedHistory}
              setConversationEl={setConversationEl}
              containerEl={containerEl}
              scroller={scroller}
              setScroller={setScroller}
              hasMoreHistory={hasMoreHistory}
              loadingMoreHistory={loadingMoreHistory}
              isMobileViewport={isMobileViewport}
              showsWorking={showsWorking}
              conversationActivity={conversationActivity}
              terminalOnlySideChat={terminalOnlySideChat}
              agentsError={agentsError}
              sandboxLaunching={sandboxLaunching}
            />
          </ChatImageGalleryProvider>
          {/* Floating reply button — scoped to the conversation container.
          Withheld when the composer refuses quotes (read-only grant or a
          structurally non-interactive session), as SideChatPane does. */}
          {!isComposerReadOnly(permissionLevel, readOnlyReason, sendDisabledReason) && (
            <SelectionPopup
              containerRef={conversationRef}
              onReply={(text, anchor) => composerRef.current?.appendReplyQuote(text, anchor)}
              onAskInSideChat={
                supportsSideChat(selectionSessionHarness)
                  ? (text) => composerRef.current?.startSideChat(text)
                  : undefined
              }
            />
          )}

          <ConnectionIndicator liveness={liveness} onShowReconnectHelp={onShowReconnectHelp} />
          {visible &&
            conversationId &&
            !isTempConvId(conversationId) &&
            !isComposerReadOnly(permissionLevel, readOnlyReason, sendDisabledReason) && (
              <VaultRequests sessionId={conversationId} working={isWorking} />
            )}
          {embedded && isComposerReadOnly(permissionLevel, readOnlyReason, sendDisabledReason) ? (
            <p className="p-3 text-center text-sm text-muted-foreground">
              {readOnlyReason ?? "You have read-only access to this session"}
            </p>
          ) : (
            <Composer
              ref={composerRef}
              disabled={disabled}
              status={status}
              isWorking={isWorking}
              canSteer={canSteer}
              onSend={onSend}
              onNewSession={onNewSession}
              onSendSlashCommand={handleSendSlashCommand}
              onStop={onStop}
              agents={agents}
              selectedAgentId={selectedAgentId}
              permissionLevel={permissionLevel}
              readOnlyReason={readOnlyReason}
              sendDisabledReason={sendDisabledReason}
              effortLevels={effortLevels}
              showEffort={showEffort}
              showModels={showModels}
              modelPickerKind={modelPickerKind}
              codexModelOptions={codexModelOptions}
              inferenceConfigured={inferenceConfigured}
              inferenceError={inferenceError}
              modelsFromLaunchPreview={modelsFromLaunchPreview}
              modelLabelOptions={modelLabelOptions}
              showCodexPlanMode={showCodexPlanMode}
              showClaudePermissionMode={showClaudePermissionMode}
              showCodexApprovalMode={showCodexApprovalMode}
              showGoalControl={showGoalControl}
              runnerOnline={runnerOnline}
              runnerStarting={
                sandboxStatus?.stage !== "failed" &&
                (sandboxLaunching || liveness.kind === "starting")
              }
              showClaudeGoalControl={showClaudeGoalControl}
              showPollyCodexGoalControl={showPollyCodexGoalControl}
              isTerminalFirst={isTerminalFirst}
              isNativeWrapper={isNativeWrapper}
              unreachable={
                !(readOnlyReason === null && nativeCodingAgentForSubagentWrapper(wrapperLabel)) &&
                !sandboxLaunching &&
                (liveness.kind === "host_offline" || liveness.kind === "local_stranded")
              }
              onShowReconnectHelp={onShowReconnectHelp}
              costRoutingEligible={costRoutingEligible}
              subagentRoutingEligible={subagentRoutingEligible}
              subAgentLabel={subAgentLabel}
              wrapperLabel={wrapperLabel}
            />
          )}
        </>
      )}
    </>
  );
});

function MessageLinkChatView({ conversationId }: { conversationId: string | null }) {
  useMessageDeepLinkChatView(conversationId);
  return null;
}

/**
 * Error state for `/c/:id` when the items endpoint fails. Shown
 * verbatim instead of falling through to the chat surface so the user
 * sees the problem (instead of a blank chat that silently posts to a
 * non-existent conversation on next send). Most common cause: invalid
 * conversation id in the URL — surfaces quickly because the store's
 * items fetch disables retries.
 */
function ConversationLoadError({
  conversationId,
  error,
}: {
  conversationId: string;
  error: Error;
}) {
  const navigate = useNavigate();
  return (
    <div className="flex flex-1 items-center justify-center px-6">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <h1 className="font-medium text-foreground text-lg">Conversation not found</h1>
        <p className="text-muted-foreground text-ui">
          Couldn't load{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">{conversationId}</code>
          : {error.message}
        </p>
        {/* Route to the home composer ("/"), which owns session creation. */}
        <Button
          type="button"
          variant="outline"
          onClick={() => void ensureConversationStreamed(conversationId)}
        >
          Retry
        </Button>
        <Button type="button" variant="outline" onClick={() => navigate("/")}>
          Start a new chat
        </Button>
      </div>
    </div>
  );
}

interface ComposerHandle {
  appendReplyQuote: (text: string, anchor?: ReplyQuoteAnchor) => void;
  startSideChat: (selectedText: string) => void;
}

interface ComposerProps {
  onNewSession: () => void;
  status: "idle" | "streaming";
  /** Local stream OR cross-client `session.status: running`. */
  isWorking: boolean;
  disabled: boolean;
  canSteer?: boolean;
  onSend: (
    text: string,
    files?: File[],
    replyDraft?: StoredReplyDraft,
    sourceDraftRevision?: string,
  ) => void | Promise<boolean>;
  /**
   * Send a recognised skill as a `slash_command` event (the REPL's wire
   * shape) instead of plaintext. When present and the typed command names
   * a known session skill, `submit()` routes through this; otherwise the
   * command falls through to `onSend` as plaintext. Undefined for
   * native-terminal sessions, which always send `/skill` as plaintext so
   * the vendor TUI loads the skill itself.
   */
  onSendSlashCommand?: (name: string, args: string) => void;
  onStop: () => void;
  agents: Agent[] | undefined;
  selectedAgentId: string | null;
  permissionLevel: number | null;
  /**
   * When non-null, the composer is forced read-only and the string is
   * shown as the textarea placeholder. Distinct from
   * ``permissionLevel === 1`` (which means "user has read-only
   * grant") — this captures the "this session structurally can't be
   * interacted with" case: e.g. a claude-native sub-agent whose
   * transcript is mirrored from disk and has no input surface. ``null``
   * leaves the existing ``permissionLevel`` gate alone.
   */
  readOnlyReason: string | null;
  /** Keeps drafting enabled while temporarily blocking submission. */
  sendDisabledReason?: string | null;
  /** Reasoning-effort options to render in `/effort` and the picker dropdown. */
  effortLevels: readonly string[];
  /** Show `/effort` and the Effort picker section. */
  showEffort: boolean;
  /** Whether the picker dropdown should include a Models section. */
  showModels: boolean;
  /** Native model picker family, when present. */
  modelPickerKind: NativeModelPickerKind | null;
  /** Runner-owned model picker rows for native sessions. */
  codexModelOptions: readonly NativeModelOption[];
  inferenceConfigured?: boolean;
  inferenceError?: string | null;
  /** The rows are a launching sandbox's preview, so a pick has no runner to confirm it. */
  modelsFromLaunchPreview?: boolean;
  /** Session catalog for display labels; host-probe rows remain menu-only. */
  modelLabelOptions?: readonly NativeModelOption[];
  /** Show the Codex Plan-mode toggle. */
  showCodexPlanMode: boolean;
  showClaudePermissionMode?: boolean;
  showCodexApprovalMode?: boolean;
  /** Show the session Goal control. */
  showGoalControl?: boolean;
  /** Whether the active session's runner tunnel is connected. */
  runnerOnline?: boolean;
  /** The session is launching or waking its runner or managed sandbox. */
  runnerStarting?: boolean;
  /** Show Polly's Claude SDK command-backed Goal control. */
  showClaudeGoalControl?: boolean;
  /** Show Polly's Codex command-backed Goal control. */
  showPollyCodexGoalControl?: boolean;
  /**
   * Terminal-first session. Presentation only: tightens the composer's
   * bottom padding to `pb-1.5` (the status line beneath already cushions
   * the edge); non-terminal-first chats use the roomier `pb-3`.
   */
  isTerminalFirst?: boolean;
  /**
   * Native-CLI wrapper session (claude-native / codex-native). Drops the
   * `/model` slash command unless the session also has a model picker
   * (`showModels`); terminal-first SDK sessions (embedded Triune REPL
   * terminal) keep it.
   */
  isNativeWrapper?: boolean;
  /**
   * The session is unreachable (`host_offline` / `local_stranded`): a message
   * can't wake it. The composer is blocked (disabled) and the reconnect
   * banner below is the only affordance.
   */
  unreachable?: boolean;
  /**
   * Open the reconnect help dialog. Always wired to the status line's host
   * badge, which turns itself into a clickable reconnect affordance whenever
   * its bound host is offline and reconnectable.
   */
  onShowReconnectHelp?: () => void;
  /** Session passes `isCostRoutingSession` (polly orchestrator, not a child); see that predicate. */
  costRoutingEligible?: boolean;
  /**
   * Session passes `isSubagentRoutingSession` — a top-level session that gets
   * the gear modal's "Subagent routing" row. Wider than `costRoutingEligible`:
   * native-terminal Claude/Codex sessions qualify here too.
   */
  subagentRoutingEligible?: boolean;
  /**
   * Sub-agent instance label when the active session is a child, e.g.
   * ``"check-account-eligibility"``; ``null``/omitted for top-level
   * sessions. Names the recipient in the idle composer placeholder.
   */
  subAgentLabel?: string | null;
  /**
   * The session's ``triune.wrapper`` label, or ``null`` when it carries
   * none. Only the identity label reads it — to name the vendor running a
   * native sub-agent child (see ``composerHarnessLabel``). Behavior gates
   * keep using ``modelPickerKind`` / ``isNativeWrapper``.
   */
  wrapperLabel?: string | null;
  /**
   * Synchronous pin: called in the same task as the composer's height
   * change so the transcript stays bottom-locked before the browser
   * paints the now-smaller viewport with the scroll offset stale — Gecko
   * visibly paints that intermediate frame, bouncing the last visible
   * message. A same-task write is the only ordering no engine paints past.
   * The callback itself decides whether the reader is bottom-locked.
   */
  onViewportShrinkPinScroll?: () => void;
}

/**
 * Build the full slash-command map for the composer: built-ins
 * first (so they top the menu), then one entry per session skill
 * keyed by the session's skill prefix and name. Insertion order matters — the
 * menu iterates ``Object.entries`` and the user sees built-ins
 * before skills.
 *
 * :param skills: Session skill metadata returned by host discovery.
 * :param showEffort: Whether this session supports Web UI effort controls.
 * :param showModel: Whether to include ``/model`` (in-process sessions
 *     and claude-native, which both honor ``conv.model_override``; see
 *     the call site).
 * :returns: Merged ``Record<command, description>``.
 */
export function buildSlashCommandMap(
  skills: readonly SkillSummary[],
  showEffort: boolean,
  showModel: boolean,
  showCompact = true,
  showBtw = false,
  showSide = false,
  skillPrefix: "/" | "$" = "/",
  supportsModelReset = false,
  showMcp = false,
  showClear = false,
): Record<string, string> {
  const m: Record<string, string> = {};
  for (const [name, description] of Object.entries(BUILTIN_SLASH_COMMANDS)) {
    if (name === "/effort" && !showEffort) continue;
    if (name === "/model" && !showModel) continue;
    if (name === "/compact" && !showCompact) continue;
    if (name === "/mcp" && !showMcp) continue;
    if (name === "/clear" && !showClear) continue;
    // /btw is a Claude Code CLI built-in — only offer it on claude-native.
    if (name === "/btw" && !showBtw) continue;
    // Expose /side only when this session supports creating a child.
    if (name === "/side" && !showSide) continue;
    m[name] = name === "/model" && supportsModelReset ? `${description} | default` : description;
  }
  for (const skill of skills) {
    m[`${skillPrefix}${skill.name}`] ??= skillMenuDescription(skill);
  }
  return m;
}

/**
 * Set of slash commands that should fill the textarea with
 * ``"/cmd "`` on menu selection rather than executing immediately.
 * Includes the arg-taking built-ins (each gated on its own capability
 * flag) plus every session skill — skills never auto-execute on
 * selection; the user sends them, and :func:`Composer.submit` routes a
 * known skill to a ``slash_command`` event (in-process) or plaintext
 * (native sessions).
 *
 * :param skills: Session skill metadata returned by host discovery.
 * :param showEffort: Whether ``/effort`` should be selectable.
 * :param showModel: Whether ``/model`` should be selectable (same gate
 *     as :func:`buildSlashCommandMap`'s ``showModel``).
 * :returns: A ``Set`` of prefixed command and skill names.
 */
export function buildSlashCommandWithArgsSet(
  skills: readonly { name: string; description: string }[],
  showEffort: boolean,
  showModel: boolean,
  showBtw = false,
  showSide = false,
  skillPrefix: "/" | "$" = "/",
): Set<string> {
  const s = new Set<string>();
  if (showEffort) s.add("/effort");
  if (showModel) s.add("/model");
  // Selecting /btw fills "/btw " so the user types the side question after it.
  if (showBtw) s.add("/btw");
  // Selecting /side fills "/side " so the user types the side question after it.
  if (showSide) s.add("/side");
  for (const skill of skills) s.add(`${skillPrefix}${skill.name}`);
  return s;
}

// Status-tray model/effort labels are shared with the landing composer — the
// single source of truth lives in @/lib/composerModelLabel (imported above).
// Re-exported here so ChatPage's existing named exports keep resolving for
// consumers (e.g. ChatPage.statusLine.test).
export { formatStatusModelLabel, formatModelEffortStatusLabel };

/**
 * Identity label for the composer status tray: which harness/agent is
 * running this session. Native vendor wrappers read as the bare vendor
 * name ("Claude" / "Codex"); SDK/bundle agents read as the agent name
 * with the brain harness in parens ("Polly (Pi)"). Lives in the status tray
 * below the composer, separate from the read-only model/effort label.
 *
 * A native sub-agent child (a Claude Code Task, a Codex collab thread) reads
 * as its vendor's product name ("Claude Code"), matching the Agents rail's
 * main row. Its ``sub_agent_name`` is the VENDOR's agent type — Claude's
 * ``subagent_type``, e.g. ``"general-purpose"`` — not a Triune agent, so
 * the wrapper label has to win over the name-based path below; the instance
 * itself is named in the idle composer placeholder.
 *
 * @param modelPickerKind - Native picker family, when the session is a
 *   claude-/codex-/cursor-native wrapper.
 * @param agentName - Bound agent name (lowercase slug), if any.
 * @param sessionHarness - Effective brain harness id (override-aware).
 * @param harnessLabels - harness id → picker label.
 * @param wrapper - The session's ``triune.wrapper`` label, if any.
 * @returns Display label, or ``null`` when nothing is known.
 */
export function composerHarnessLabel(
  modelPickerKind: NativeModelPickerKind | null,
  agentName: string | null | undefined,
  sessionHarness: string | null,
  harnessLabels: Record<string, string> = BRAIN_HARNESS_LABELS,
  wrapper: string | null = null,
): string | null {
  const nativeSubagent = nativeCodingAgentForSubagentWrapper(wrapper);
  if (nativeSubagent) return nativeSubagent.displayName;
  if (modelPickerKind === "claude") return "Claude";
  if (modelPickerKind === "codex") return "Codex";
  if (modelPickerKind === "cursor") return "Cursor";
  if (modelPickerKind === "kiro") return "Kiro";
  if (modelPickerKind === "opencode") return "OpenCode";
  if (modelPickerKind === "devin") return "Devin";
  const display = agentName ? agentDisplayLabel(agentName) : null;
  const harness = sessionHarness ? (harnessLabels[sessionHarness] ?? null) : null;
  if (display && harness) return `${display} (${harness})`;
  return display ?? harness;
}

/**
 * Status tray under the composer: branch left, model/context right.
 * Pulled up behind the card so a shelf peeks below; skips render when empty.
 * Session cost lives in the header agent-info popover, not here.
 */
function ComposerStatusLine() {
  const useChatStore = useConversationChatStore();
  const conversationId = useChatStore((s) => s.conversationId);
  const codexPlanMode = useChatStore((s) => s.codexPlanMode);

  // The PR link, context ring, and goal indicator live in the workspace bar;
  // this line carries only the plan-mode marker.
  const showPlanMode = !!conversationId && codexPlanMode;
  if (!showPlanMode) return null;

  return (
    <div
      data-testid="composer-status-line"
      className={cn(
        // -mt-4 tucks under the card; pt-5.5 keeps content below the overlap.
        "mx-auto -mt-4 flex w-full items-center justify-end gap-3 rounded-b-2xl px-4 pb-1.5 pt-5.5",
        COMPOSER_COLUMN_WIDTH,
      )}
    >
      <div className="flex min-w-0 shrink-0 items-center gap-3">
        {showPlanMode && (
          <span
            data-testid="composer-plan-mode"
            className="inline-flex items-center gap-1 text-sm font-medium text-foreground"
          >
            <FileTextIcon className="ui-icon" />
            <span>Plan mode</span>
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Resolve the idle composer's sub-agent label, mirroring the Agents rail's child-row label
 * (``childPrimaryLabel`` in ``SubagentsPanel``).
 *
 * The spawn tool seeds a sub-agent's title as ``"{tool}:{name}"`` (e.g.
 * ``"claude_code:check-account-eligibility"``), so the human instance name
 * is the suffix after the first ``":"``. User-added rows carry a reserved
 * ``"ui:<agent>:<name>"`` sentinel; the ``"ui:"`` marker is stripped first
 * so the suffix is still the human name. Falls back to the bare title,
 * then the sub-agent type, then the bound agent name.
 *
 * @param session - The active session snapshot, or ``null`` while it loads
 *   / on the new-chat landing.
 * @returns The sub-agent label, e.g. ``"check-account-eligibility"``, or
 *   ``null`` for a top-level session or while the snapshot loads.
 */
export function subAgentComposerLabel(
  session: Pick<
    Session,
    "parentSessionId" | "title" | "subAgentName" | "agentName" | "labels"
  > | null,
): string | null {
  if (!session || session.parentSessionId == null) return null;
  const claudeLabel = claudeNativeSubagentLabel(session.labels, session.subAgentName);
  if (claudeLabel) return claudeLabel;
  // Codex children (incl. /side forks) title as "codex-native-ui-subagent:<uuid>";
  // show the friendly nickname label ("Side chat") instead of that UUID suffix.
  const codexLabel = codexNativeSubagentLabel(session.labels);
  if (codexLabel) return codexLabel;
  // Strip the user-added "ui:" sentinel so its "agent:name" suffix reads
  // like an LLM-spawned title.
  let title = session.title ?? null;
  if (title?.startsWith("ui:")) title = title.slice(3);
  if (title?.includes(":")) {
    const suffix = title.split(":").slice(1).join(":");
    if (suffix) return suffix;
  }
  // Last-resort display string: a sub-agent session always has a seeded
  // title in practice, so the final "sub-agent" only guards a degenerate
  // all-null snapshot.
  return title ?? session.subAgentName ?? session.agentName ?? "sub-agent";
}

/**
 * Whether the composer refuses input: a read-only grant or a structurally
 * non-interactive session. A temporary send block keeps the level-1 fallback
 * of a still-starting client-only conversation editable.
 */
export function isComposerReadOnly(
  permissionLevel: number | null,
  readOnlyReason: string | null,
  sendDisabledReason: string | null,
): boolean {
  return readOnlyReason !== null || (permissionLevel === 1 && sendDisabledReason === null);
}

/**
 * Pill above the composer tallying running background tasks (a dev server, a
 * background shell, a sub-agent), shown independently of the "Working…" shimmer.
 *
 * The tally expands into a card listing each running shell by name: on hover
 * for a mouse, on tap for touch (which focuses it, so a tap outside closes it
 * via blur), and on focus for the keyboard. It morphs in place — the same
 * element tweens width and height to the measured content size at a constant
 * corner radius (CSS can't animate to an `auto` size), growing upward out of an
 * absolute layer over a hidden spacer so the composer below never shifts. A
 * count-only edge (older runner, no per-shell detail) stays a plain tally.
 *
 * The whole pill floats as an overlay pinned just above the composer (its form
 * is `relative`, this is `bottom-full`) rather than taking a flow row — a
 * reserved row would butt against the transcript's bottom overflow edge and
 * clip the last line. Only the pill itself takes pointer events so the
 * transcript underneath stays interactive.
 */
/**
 * The message-input composer: textarea, attachments, slash-command
 * suggestions menu, and the send/stop controls. Exported for direct
 * unit testing of the slash-command keyboard behavior.
 */
function ComposerImpl(
  {
    status,
    isWorking,
    disabled: baseDisabled,
    canSteer,
    onSend,
    onSendSlashCommand,
    onNewSession,
    onStop,
    agents,
    selectedAgentId,
    permissionLevel,
    readOnlyReason,
    sendDisabledReason = null,
    effortLevels,
    showEffort,
    showModels,
    modelPickerKind,
    codexModelOptions,
    inferenceConfigured,
    inferenceError,
    modelsFromLaunchPreview,
    modelLabelOptions = codexModelOptions,
    showCodexPlanMode,
    showClaudePermissionMode = false,
    showCodexApprovalMode = false,
    showGoalControl = false,
    runnerOnline,
    runnerStarting = false,
    showClaudeGoalControl = false,
    showPollyCodexGoalControl = false,
    isNativeWrapper = false,
    unreachable = false,
    onShowReconnectHelp,
    costRoutingEligible = false,
    subAgentLabel = null,
    wrapperLabel = null,
    onViewportShrinkPinScroll,
  }: ComposerProps,
  ref: ForwardedRef<ComposerHandle>,
) {
  const useChatStore = useConversationChatStore();
  const workbench = useWorkbenchActions();
  const composerFocus = useWorkbenchComposerFocus();
  const workbenchRef = useRef(workbench);
  workbenchRef.current = workbench;
  const [subchatBusy, setSubchatBusy] = useState(false);
  const embedded = useContext(EmbeddedChatContext);
  const composerMounted = useRef(true);
  useEffect(() => {
    composerMounted.current = true;
    return () => {
      composerMounted.current = false;
    };
  }, []);
  const focused = useConversationChatFocused();
  const visible = useConversationChatVisible();
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const workspaceSwitching = useChatStore((s) => s.workspaceSwitching);
  const disabled = baseDisabled || workspaceSwitching;
  const {
    draft,
    value,
    setValue,
    fullText,
    storedReplyDraft,
    activeTextId,
    focusText,
    editText,
    replaceText,
    appendQuote,
    removeQuote,
    moveQuote,
    undoQuoteMove,
  } = useReplyDraft();
  const [submitWithModEnter] = useState(() => readSubmitWithModEnter());
  const [commandError, setCommandError] = useState<string | null>(null);
  const [planModeBusy, setPlanModeBusy] = useState(false);
  const [goalDialogOpen, setGoalDialogOpen] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  // Active "@"-file-mention being typed, plus its highlighted row and the
  // workspace paths the user has already tagged. ``@``-mention is wired for
  // the native coding-agent sessions (see ``mentionEnabled``): those harnesses
  // run in the workspace and read a file from an "[Attached: …]" marker, so a
  // tagged path is delivered by prepending that marker at send time — no
  // upload, the agent reads the on-disk file directly.
  // Active "@"-mention token (owned here; the shared useMentionBrowser hook
  // owns the selection index, tagged chips, and attach/drill/keyboard glue).
  const [mention, setMention] = useState<MentionState | null>(null);
  // Attachments pushed in from outside the composer (e.g. the file viewer's
  // "Attach to agent" button). Drained into ``mentionedItems`` below, then
  // cleared from the store so they aren't re-applied.
  const pendingComposerAttachments = useChatStore((s) => s.pendingComposerAttachments);
  // Text + attachments handed back by a send that failed before the server
  // took ownership. Drained below so the message can be retried.
  const failedSendDraft = useChatStore((s) => s.failedSendDraft);
  // A restored failed-send draft whose fate is still unknown — flips to
  // `delivered` when the send turns out to have reached the server, so the
  // retraction effect below can empty the composer.
  const restoredSendDraft = useChatStore((s) => s.restoredSendDraft);
  const pendingFailedSendRestore = useRef<{ stableId: string; draft: typeof draft } | null>(null);
  const hasPendingInitialMessage = useChatStore((s) =>
    s.pendingUserMessages.some((message) => message.initialDraft !== undefined),
  );
  // A settled /btw side-chat overlay is open, so Escape dismisses it here
  // (before the "Esc cancels turn" branch) rather than interrupting a turn.
  const btwSidechat = useChatStore((s) => s.btwSidechat);
  const dismissBtwSidechat = useChatStore((s) => s.dismissBtwSidechat);
  // While the /btw "Claude Quick Answer" overlay is open, lock the composer:
  // the side chat is modal (like the terminal overlay), so the next input is
  // Esc / ✕ to dismiss it, not a new message.
  const composerLockedByBtw = btwSidechat !== null;
  // The composer's own Escape handler can't fire while the textarea is
  // disabled (disabled inputs emit no keydown), so close the overlay from a
  // document-level Escape while it's open — matching native Claude Code.
  useEffect(() => {
    if (!composerLockedByBtw || !focused) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        dismissBtwSidechat();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [composerLockedByBtw, dismissBtwSidechat, focused]);
  // The conversation whose draft the composer's value/files currently hold.
  // Trails `conversationId` by one commit across a session switch; see the
  // draft-restore effect.
  const [settledConversationId, setSettledConversationId] = useState<string | null>(null);
  const draftConversationIdRef = useRef<string | null>(null);
  const queueSubmitPendingRef = useRef(new Map<string | null, { steerAll?: () => void }>());
  const [savingDraftRevision, setSavingDraftRevision] = useState<string>();
  const pendingQueueRecalls = useRef(new Set<string>());
  const submittedDraftRef = useRef<{
    owner: string | null;
    outgoing: string;
    unchanged: () => boolean;
  } | null>(null);
  // Nonce bumped when bare "/model" is submitted; opens the AgentPicker
  // dropdown instead of sending (see submit()).
  const [pickerOpenNonce, setPickerOpenNonce] = useState(0);
  // Single send-telemetry point (see submit()). Emitting here rather than via
  // the Button's componentId covers Enter-key sends too — a textarea Enter never
  // submits the form, so it would otherwise bypass the Button entirely.
  const { trackClick } = useTriuneAnalytics();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const tailTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const bindTailTextarea = useCallback((element: HTMLTextAreaElement | null) => {
    tailTextareaRef.current = element;
    if (element && !textareaRef.current?.isConnected) textareaRef.current = element;
  }, []);
  // Declared after textareaRef so dictation can place the caret after the
  // text it inserts (and insert at the caret rather than the draft's end).
  // Highlight overlay mirroring the textarea; scroll-synced so the tinted
  // `/skill` token stays aligned once the draft grows past the visible rows.
  const backdropRef = useRef<HTMLDivElement>(null);
  const isStreaming = status === "streaming";

  // Read-only when either the user lacks a write grant OR the session
  // is structurally non-interactive (``readOnlyReason``). The
  // structural reason takes priority for the placeholder text since it
  // explains *why* this specific row can't receive input.
  const isReadOnly = isComposerReadOnly(permissionLevel, readOnlyReason, sendDisabledReason);
  // A pending elicitation addressed to this session parks the turn
  // server-side (the runner blocks on the verdict Future), so a message
  // sent now would sit queued and unread until the card is answered —
  // and for native wrappers the injected text could land in the vendor
  // TUI's permission prompt. Lock the SEND path until the verdict is in
  // (submit() guard + disabled Send button), but keep the textarea itself
  // editable: disabling it ejects browser focus mid-word when a prompt
  // lands while the user is typing, silently dropping their keystrokes.
  // Mirrored sub-agent prompts (targetSessionId set to a child session)
  // don't gate this session's inbox, so they don't lock it.
  const hasPendingElicitation = useChatStore((s) =>
    hasPendingOwnElicitation(s.blocks, s.conversationId),
  );

  const codexPlanMode = useChatStore((s) => s.codexPlanMode);
  // Harness/agent identity shown in the status tray below the card, separate
  // from the composer's read-only model/effort label.
  const sessionHarness = useChatStore((s) => s.sessionHarness);
  const interruptPhase = useChatStore((s) => s.interruptRequest?.phase);
  const needsNativeTurn = useChatStore(
    (s) =>
      s.sessionHarness === "codex-native" &&
      s.sessionStatus === "running" &&
      (s.activeResponse?.state !== "streaming" || !isCodexTurn(s.activeResponse.responseId)),
  );
  const interruptUnavailable = useChatStore(
    (s) =>
      s.interruptRequest?.phase === "sending" ||
      Boolean(
        embedded?.subchat &&
        usesNativeSideChatFork(s.sessionHarness) &&
        s.activeResponse?.state !== "streaming" &&
        (s.sessionStatus !== "running" || s.activeResponse !== null),
      ),
  );
  const nativeTerminalSession = useChatStore((s) => s.isNativeTerminalSession);
  const subAgentName = useChatStore((s) => s.subAgentName);
  const brainHarnessLabels = useBrainHarnessLabels();
  const harnessLabel = composerHarnessLabel(
    modelPickerKind,
    // For a sub-agent (head) session, identify the head family being viewed
    // (e.g. the GPT head → "Gpt") rather than the bundle orchestrator
    // ("Debby") — the bundle is already named in the breadcrumb / Agents rail.
    // A native sub-agent's name is vendor-side, not a Triune head, so the
    // wrapper below outranks it.
    subAgentName ??
      agents?.find((a) => a.id === selectedAgentId)?.name ??
      agents?.[0]?.name ??
      null,
    sessionHarness,
    brainHarnessLabels,
    wrapperLabel,
  );

  // Preserve unsent text + file attachments per session so switching
  // tabs and coming back restores the draft. The shared draft store also lets
  // the sidebar surface which sessions have unfinished composer content.
  const conversationId = useChatStore((s) => s.conversationId);
  const dictation = useReplyDictation(conversationId, draft, activeTextId, editText, textareaRef);
  const queuedMessages = useChatStore((s) => s.queuedMessages);
  const recoveredMessages = useChatStore((s) => s.recoveredMessages);
  const sessionStatus = useChatStore((s) => s.sessionStatus);
  const loadingConversation = useChatStore((s) => s.loadingConversation);
  const boundAgentId = useChatStore((s) => s.boundAgentId);
  const maybeFlushQueuedHead = useChatStore((s) => s.maybeFlushQueuedHead);
  const dequeueMessage = useChatStore((s) => s.dequeueMessage);
  const steerMessage = useChatStore((s) => s.steerMessage);
  const steerAllQueuedMessages = useChatStore((s) => s.steerAllQueuedMessages);
  const reorderQueuedMessage = useChatStore((s) => s.reorderQueuedMessage);
  // No server session behind a temp id: the create window skips session queries.
  const composerSessionId = isTempConvId(conversationId) ? null : conversationId;
  useEffect(() => {
    if (needsNativeTurn && composerSessionId && !loadingConversation)
      void useChatStore.getState().stop(composerSessionId, false, "discover");
  }, [needsNativeTurn, composerSessionId, loadingConversation, useChatStore]);
  const { session: composerSession } = useSession(composerSessionId);
  // Drain the queue whenever idle with a waiting head — level-triggered so a
  // message queued right after the turn ended (or after an SSE reconnect that
  // carries no fresh idle transition) still sends instead of stranding. Hold
  // while unreachable: flushing would POST into a void (no executor / no host
  // to wake), bypassing onSend's reconnect dialog. The next reachable render
  // re-fires this effect and drains. `boundAgentId` is a dep because the flush
  // needs it: on navigate-back the binding lands after the status settles, and
  // without this dep the effect wouldn't re-fire to drain a queue for the
  // returned-to conversation.
  useEffect(() => {
    if (unreachable) return;
    maybeFlushQueuedHead();
    if (!queuedMessages.some((message) => message.conversationId === conversationId)) return;
    const onVisible = () => {
      if (!document.hidden) maybeFlushQueuedHead();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [
    status,
    sessionStatus,
    loadingConversation,
    workspaceSwitching,
    hasPendingInitialMessage,
    composerSession?.status,
    queuedMessages,
    conversationId,
    boundAgentId,
    unreachable,
    maybeFlushQueuedHead,
  ]);
  // A send held while the host was offline goes out once the host is back.
  useReleaseHostHeldSends(composerSessionId);
  const mcpPanelRequested = composerSessionId !== null && value.trim() === "/mcp";
  const nativeMcpHarness = nativeCodingAgentForHarness(sessionHarness)?.key;
  const hostMcpHarness =
    nativeMcpHarness !== undefined && isBrandHarness(nativeMcpHarness) ? nativeMcpHarness : null;
  const inheritedHostId = useSyncExternalStore(subscribeSessionHostChanges, () =>
    composerSessionId === null ? null : getSessionHost(composerSessionId),
  );
  const hostMcpRoutingId =
    sessionRoutingHostId(composerSession?.hostId, composerSession?.labels) ?? inheritedHostId;
  // Poll while a host server awaits sign-in: the user completes it elsewhere.
  const hostMcpQuery = useHostMcpServers(
    hostMcpRoutingId,
    mcpPanelRequested && hostMcpHarness !== null,
    useCallback(
      (servers: HostMcpServer[] | undefined) =>
        servers?.some(
          (server) =>
            server.harness === hostMcpHarness && server.auth_status === "sign_in_required",
        )
          ? HOST_MCP_SIGN_IN_POLL_MS
          : false,
      [hostMcpHarness],
    ),
  );
  const hostMcpStatus =
    hostMcpHarness === null
      ? undefined
      : hostMcpRoutingId === null
        ? "Host MCP servers unavailable: this session has no known host."
        : hostMcpQuery.isError
          ? "Couldn’t load MCP servers from this session’s host."
          : undefined;
  const mcpSettingsParams = new URLSearchParams();
  if (hostMcpRoutingId) mcpSettingsParams.set("host", hostMcpRoutingId);
  if (nativeMcpHarness && sessionHarness) mcpSettingsParams.set("harness", sessionHarness);
  const mcpSettingsHref = mcpSettingsParams.size
    ? `/settings/connectors?${mcpSettingsParams}`
    : "/settings/connectors";
  const composerBranch = useChatStore((s) => s.gitBranch);
  const claudePermissionMode = useChatStore((s) => s.claudePermissionMode);
  const codexApprovalMode = useChatStore((s) => s.codexApprovalMode);
  const terminalPromptPending = useChatStore((s) => Boolean(s.blockedOn));
  const permissionPromptPending = hasPendingElicitation || terminalPromptPending;
  const [permissionRequest, setPermissionRequest] = useState<{
    sessionId: string;
    confirmedMode: string;
  } | null>(null);
  const [modelConfigBusy, setConfigBusy] = useState(false);
  const configBusy = modelConfigBusy || workspaceSwitching;
  const configBusyRef = useRef(false);

  // Ctrl+Shift+M opens the model picker, the keyboard equivalent of bare
  // "/model" (same nonce bump). Gated like the gear's model-open path: a picker
  // exists and the gear isn't disabled (not read-only, unreachable, or busy).
  useModelPickerHotkey(
    () => setPickerOpenNonce((n) => n + 1),
    focused &&
      showModels &&
      codexModelOptions.length > 0 &&
      !isReadOnly &&
      !unreachable &&
      !configBusy,
  );
  const hydratedComposerContext = useMemo(
    () => composerContextFromLabels(composerSession?.labels),
    [composerSession?.labels],
  );
  const sessionWorkspace = composerSession?.workspace;
  const composerWorkspace = sessionWorkspace?.trim()
    ? sessionWorkspace
    : hydratedComposerContext.workingDirectory.kind === "selected"
      ? hydratedComposerContext.workingDirectory.path
      : undefined;
  // Live workspace/branch/PR status for the workspace bar (lane-3 shared hook):
  // the branch comes from the host's `git worktree list`, never a PR head.
  const composerGit = useComposerGitStatus({
    sessionId: composerSessionId,
    hostId: composerSession?.hostId ?? null,
    workspace: composerWorkspace ?? null,
    creationBranch: composerSession?.gitBranch ?? composerBranch ?? null,
  });
  const composerQueuedMessages = queuedMessages.filter(
    (message) =>
      message.conversationId === conversationId &&
      (!savingDraftRevision || message.sourceDraftRevision !== savingDraftRevision),
  );
  const hasQueuedComposerMessages = composerQueuedMessages.length > 0;
  const composerRecoveries = recoveredMessages.filter(
    (message) => message.conversationId === conversationId,
  );
  const composerContextWindow = useChatStore((s) => s.contextWindow);
  const composerTokensUsed = useChatStore((s) => s.tokensUsed);
  const openComposerGithubTab = useOpenGithubTab();
  // Devin shares this control but not Claude's vocabulary: its rungs are
  // normal / accept-edits / smart / dangerous, cycled in the TUI.
  const devinPermissionControl = modelPickerKind === "devin";
  const permissionOptions = showClaudePermissionMode
    ? devinPermissionControl
      ? DEVIN_NATIVE_PERMISSION_MODES
      : CLAUDE_NATIVE_SWITCHABLE_PERMISSION_MODES
    : CODEX_NATIVE_RUNTIME_APPROVAL_PRESETS;
  const permissionRequestPending = permissionRequest?.sessionId === conversationId;
  const selectedPermissionMode = permissionRequestPending
    ? permissionRequest.confirmedMode
    : showClaudePermissionMode
      ? claudePermissionMode
      : codexApprovalMode;
  const permissionLabel = showClaudePermissionMode
    ? devinPermissionControl
      ? (DEVIN_NATIVE_PERMISSION_MODES.find((m) => m.value === selectedPermissionMode)?.label ??
        selectedPermissionMode)
      : claudePermissionModeLabel(selectedPermissionMode)
    : codexApprovalModeLabel(selectedPermissionMode);
  const permissionControlInteractive =
    (showClaudePermissionMode || showCodexApprovalMode) &&
    !isReadOnly &&
    !unreachable &&
    isOwnerLevel(permissionLevel);
  const isCurrentComposer = (sessionId: string | null) =>
    composerMounted.current && useChatStore.getState().conversationId === sessionId;
  const notifyCommandFailure = (message: string) => () => {
    if (isCurrentComposer(conversationId)) toast.error(message);
  };
  // After a Shift+Tab press that didn't land (refused, downgraded or failed),
  // the next press continues past that mode instead of retrying it.
  const cycleCursorRef = useRef<{ sessionId: string | null; from: string; past: string } | null>(
    null,
  );
  const currentPermissionMode = (): string => {
    const state = useChatStore.getState();
    return showClaudePermissionMode ? state.claudePermissionMode : state.codexApprovalMode;
  };
  /** Skip refused modes while cycling, but leave a prompt-blocked mode available to retry. */
  const changePermission = async (mode: string): Promise<"applied" | "skip" | "retry"> => {
    const store = useChatStore.getState();
    const sourceSessionId = store.conversationId;
    if (
      !permissionControlInteractive ||
      !sourceSessionId ||
      sourceSessionId !== conversationId ||
      store.workspaceSwitching ||
      configBusyRef.current ||
      store.blockedOn ||
      hasPendingOwnElicitation(store.blocks, sourceSessionId)
    )
      return "retry";
    setCommandError(null);
    setPermissionRequest({ sessionId: sourceSessionId, confirmedMode: currentPermissionMode() });
    configBusyRef.current = true;
    setConfigBusy(true);
    try {
      if (showClaudePermissionMode) await store.setClaudePermissionMode(mode);
      else if (showCodexApprovalMode) await store.setCodexApprovalMode(mode);
      if (!isCurrentComposer(sourceSessionId)) return "retry";
      // The store reconciles to the mode the server confirms the session reached.
      const landed = currentPermissionMode() === mode;
      if (landed) cycleCursorRef.current = null;
      return landed ? "applied" : "skip";
    } catch (error) {
      if (!isCurrentComposer(sourceSessionId)) return "retry";
      if (
        showClaudePermissionMode &&
        !devinPermissionControl &&
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === "conflict"
      ) {
        cycleCursorRef.current = null;
        toast.error("Check Claude for a pending prompt, then try again.");
        return "retry";
      }
      toast.error("Couldn’t change permission mode. Try again.");
      return "skip";
    } finally {
      configBusyRef.current = false;
      if (composerMounted.current) {
        setPermissionRequest(null);
        setConfigBusy(false);
      }
    }
  };
  // Leaving a mode the chip can't switch back to (e.g. Codex read-only) stays a menu pick.
  const isSwitchableMode = (mode: string) =>
    permissionOptions.some((option) => option.value === mode);
  const nextFromSelected =
    permissionControlInteractive &&
    !permissionPromptPending &&
    !configBusy &&
    isSwitchableMode(selectedPermissionMode)
      ? nextCycledPermissionMode(permissionOptions, selectedPermissionMode)
      : null;
  /** Shift+Tab: step to the next permission mode. Returns whether it took the key. */
  const cyclePermissionMode = (): boolean => {
    if (!permissionControlInteractive || permissionPromptPending) return false;
    // Hold the key while a change is in flight so focus doesn't jump away.
    if (configBusyRef.current) return true;
    const state = useChatStore.getState();
    const sessionId = state.conversationId;
    if (
      state.conversationId !== conversationId ||
      state.workspaceSwitching ||
      state.blockedOn ||
      hasPendingOwnElicitation(state.blocks, state.conversationId)
    )
      return false;
    // Read the store, not the render: a change may have landed since the last render.
    const selected = currentPermissionMode();
    if (!isSwitchableMode(selected)) return false;
    const cursor = cycleCursorRef.current;
    const resume = cursor?.sessionId === sessionId && cursor.from === selected ? cursor.past : null;
    const resumed =
      resume === null
        ? null
        : nextCycledPermissionMode(permissionOptions, resume, new Set([selected]));
    // With nothing else to move to, retry the failed mode.
    const next = resumed ?? nextCycledPermissionMode(permissionOptions, selected);
    if (next === null) return false;
    void changePermission(next).then((result) => {
      if (result === "skip" && isCurrentComposer(sessionId))
        cycleCursorRef.current = { sessionId, from: currentPermissionMode(), past: next };
    });
    return true;
  };
  useEffect(() => setGoalDialogOpen(false), [conversationId]);
  const { goal, setGoal: setGoalState } = useGoalState(
    composerSessionId,
    showGoalControl && runnerOnline === true,
  );
  // "@"-file-mention is scoped to the native coding-agent harnesses: their
  // vendor CLIs run in the workspace and read an on-disk file from an
  // attachment marker the executor already emits. In-process SDK sessions
  // get no mention menu, so the workspace listing is never fetched for them
  // (``enabled`` gate below). Codex's marker says "Attached file:" while the
  // others say "Attached:" — see ``mentionMarkerFor``. ``sessionHarness`` is
  // already read above for the status-tray harness label.
  // Derive from the canonical native-agent registry (which folds reversed
  // spellings like ``native-pi``) rather than a literal harness-string compare,
  // so the composer's "@" entry point can't split-brain from the file viewer's
  // "Attach to agent" gate (``canAttachToAgent``), which already uses it.
  const mentionEnabled = nativeCodingAgentForHarness(sessionHarness) !== undefined;
  const workspaceFilesQuery = useWorkspaceAllFiles(composerSessionId ?? undefined, {
    enabled: mentionEnabled,
  });
  const mentionEnvironment = useWorkspaceEnvironment(composerSessionId ?? undefined, {
    enabled: mentionEnabled && mention !== null,
  });
  const valueRef = useRef(fullText);
  valueRef.current = fullText;
  const replyDraftRef = useRef(storedReplyDraft);
  replyDraftRef.current = storedReplyDraft;
  // Guards against React StrictMode double-invoke in development:
  // setup → cleanup → setup runs cleanup before the user has touched
  // the input, which would delete the draft. Only save when the user
  // has actually changed the value since the last restore.
  const dirtyRef = useRef(false);
  const publishedDraftRef = useRef<SessionDraft | undefined>(undefined);
  // On mobile, programmatic focus immediately summons the software keyboard.
  // Keep desktop's fast-type affordance, but let mobile users explicitly tap
  // the composer when switching back from Terminal or changing sessions.
  const isMobile = useIsMobileViewport();
  const isCoarsePointer = useIsCoarsePointer();
  const preventsKeyboardSubmit = isMobile || isCoarsePointer;
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;

  // Attachments — same hook as the landing composer; the live composer's
  // own side effects (dirty tracking, desktop refocus) stay in the
  // callbacks so the hook never learns about sessions or focus.
  const {
    files,
    attachmentError,
    addFiles,
    removeFile,
    replaceFiles,
    restoreFiles,
    onPaste,
    clearError,
    clear: clearAttachments,
    accept: fileAccept,
  } = useComposerAttachments({
    onAccepted: () => {
      dirtyRef.current = true;
      // Return focus to the composer so the user can keep typing right
      // after attaching (the file picker / paperclip button steals it).
      if (focusedRef.current && !isMobileRef.current) textareaRef.current?.focus();
    },
    onRemoved: () => {
      dirtyRef.current = true;
    },
  });
  const filesRef = useRef(files);
  filesRef.current = files;
  // The restore effects below key off conversation state and reach the
  // attachment actions through a ref rather than widening their dependency
  // lists.
  const attachmentsRef = useRef({ restoreFiles, replaceFiles });
  attachmentsRef.current = { restoreFiles, replaceFiles };

  useEffect(() => {
    let cancelled = false;
    const previousConversationId = draftConversationIdRef.current;
    const promoted =
      conversationId &&
      previousConversationId &&
      isTempConvId(previousConversationId) &&
      !isTempConvId(conversationId)
        ? promoteSessionDraft(previousConversationId, conversationId)
        : undefined;
    const restored = promoted ?? (conversationId ? getSessionDraft(conversationId) : undefined);
    publishedDraftRef.current = restored;
    replaceText(restored?.text ?? "", restored?.replyDraft);
    textareaRef.current = tailTextareaRef.current;
    attachmentsRef.current.restoreFiles(restored?.files ?? []);
    dirtyRef.current = false;
    // Publish which conversation the composer's text now belongs to. The
    // failed-send restore below reads value/files through refs, which still
    // hold the OUTGOING conversation's text during this commit — it waits for
    // this to settle rather than mistaking that for "the user is typing".
    setSettledConversationId(conversationId ?? null);
    draftConversationIdRef.current = conversationId ?? null;
    if (!workbenchRef.current && focusedRef.current && !isMobileRef.current)
      tailTextareaRef.current?.focus({ preventScroll: true });

    if (conversationId) {
      void hydrateSessionDraft(conversationId).then(
        (saved) => {
          if (cancelled || dirtyRef.current || draftConversationIdRef.current !== conversationId)
            return;
          if (saved === restored) return;
          publishedDraftRef.current = saved;
          replaceText(saved?.text ?? "", saved?.replyDraft);
          attachmentsRef.current.restoreFiles(saved?.files ?? []);
        },
        (error) => {
          console.warn("Draft restoration failed", error);
          toast.error("Could not restore the saved draft.");
        },
      );
    }

    return () => {
      cancelled = true;
      if (!conversationId || !dirtyRef.current) return;
      const last = publishedDraftRef.current;
      if (
        last &&
        last.text === valueRef.current &&
        last.files === filesRef.current &&
        last.replyDraft === replyDraftRef.current
      )
        return;
      setSessionDraft(conversationId, {
        text: valueRef.current,
        files: filesRef.current,
        replyDraft: replyDraftRef.current,
      });
    };
  }, [conversationId, replaceText]);

  // Publish edits as they happen so the open sidebar updates immediately,
  // rather than only learning about a draft when this composer unmounts.
  useEffect(() => {
    if (!conversationId || settledConversationId !== conversationId || !dirtyRef.current) return;
    const snapshot = { text: fullText, files, replyDraft: storedReplyDraft };
    publishedDraftRef.current = snapshot;
    setSessionDraft(conversationId, snapshot);
  }, [conversationId, settledConversationId, fullText, files, storedReplyDraft]);

  const terminalPending = useChatStore((s) => s.terminalPending);
  const hostOnline = useSessionHostOnline(composerSessionId ?? undefined);
  const skillParentId =
    embedded?.subchat && !(composerSession?.hostId && composerSession.workspace)
      ? parentIdFromLabels(composerSession?.labels ?? undefined)
      : null;
  const skillParent = useSession(skillParentId);
  const skillSession =
    composerSession?.hostId && composerSession.workspace ? composerSession : skillParent.session;
  const {
    skills,
    skillsStatus,
    refetch: refreshSkills,
  } = useSkills({
    target:
      skillSession?.id && skillSession.hostId && skillSession.workspace
        ? {
            sessionId: composerSessionId ?? skillSession.id,
            scope: {
              hostId: skillSession.hostId,
              harness: skillSession.harness,
              workspace: skillSession.workspace,
              agentId: skillSession.agentId,
              subAgentName: skillSession.subAgentName,
            },
          }
        : null,
    enabled: !isReadOnly && hostOnline !== false,
    starting:
      !isReadOnly &&
      (runnerStarting || terminalPending || Boolean(skillParentId && skillParent.isLoading)),
  });
  // ``/model`` writes ``conv.model_override`` (the same column the REPL's
  // ``/model`` and native pickers write). In-process harnesses re-resolve
  // it each turn; native wrappers expose it only when they have a picker
  // path that the runner can propagate without blocking the vendor TUI.
  const showModel = !isNativeWrapper || showModels;
  // Configured sessions reset through their saved policy; native resets
  // otherwise require a harness that can clear its live model override.
  const supportsModelReset =
    !!inferenceConfigured ||
    (modelPickerKind
      ? ["opencode", "acp", "configured"].includes(modelPickerKind)
      : !isNativeWrapper);
  // /compact is functional for native wrappers (claude-native,
  // codex-native), which inject the slash command into the terminal, and
  // for claude-sdk, whose runner sends /compact to the live SDK client to
  // trigger native compaction. Other SDK harnesses don't support it yet.
  const showCompact = isNativeWrapper || sessionHarness === "claude-sdk";
  // /clear runs the harness's own /clear in the session terminal, which moves
  // the terminal onto a fresh session the view then follows.
  const showClear = sessionHarness === "claude-native" || sessionHarness === "codex-native";
  // /btw is a Claude Code CLI built-in (side chat), so offer it only on
  // claude-native sessions. Selected/typed, it sends as plaintext to the
  // vendor TUI (see submit) — the forwarder relays its answer to the overlay.
  const showBtw = sessionHarness === "claude-native";
  const skillPrefix = skillInvocationPrefix(sessionHarness);
  const showSide = supportsSideChat(sessionHarness);
  const slashCommands = useMemo(() => {
    const commands = buildSlashCommandMap(
      skills,
      showEffort,
      showModel,
      showCompact,
      showBtw,
      showSide,
      skillPrefix,
      supportsModelReset,
      composerSessionId !== null,
      showClear,
    );
    if (commands["/effort"])
      commands["/effort"] =
        `Set reasoning effort: /effort ${[...effortLevels, "default"].join(" | ")}`;
    if (commands["/side"]) commands["/side"] = "Open a subchat and send an optional message";
    return commands;
  }, [
    skills,
    effortLevels,
    showEffort,
    showModel,
    showCompact,
    showBtw,
    showSide,
    skillPrefix,
    supportsModelReset,
    composerSessionId,
    showClear,
  ]);
  const slashCommandNames = useMemo(() => Object.keys(slashCommands), [slashCommands]);
  // Skills always need an optional argument fill-in so the user can
  // type extra context after the name; built-in commands keep their
  // existing fill/execute split.
  const slashCommandsWithArgs = useMemo(
    () =>
      buildSlashCommandWithArgsSet(skills, showEffort, showModel, showBtw, showSide, skillPrefix),
    [skills, showEffort, showModel, showBtw, showSide, skillPrefix],
  );

  // Suggest names until a space starts the arguments; exclude file paths.
  const trimmedValue = value.trimStart();
  const hasCommandPrefix = trimmedValue.startsWith("/") || trimmedValue.startsWith(skillPrefix);
  // Tint only the command or skill token, leaving arguments in the default color.
  const composerIsCommand =
    draft.quotes.length === 0 &&
    files.length === 0 &&
    !inlineMentions(value).length &&
    hasCommandPrefix &&
    splitSlashCommand(value, slashCommandNames) !== null;
  const toggleCodexPlanMode = async () => {
    if (planModeBusy) return;
    const sourceSessionId = useChatStore.getState().conversationId;
    setCommandError(null);
    setPlanModeBusy(true);
    try {
      await useChatStore.getState().setCodexPlanMode(!codexPlanMode);
    } catch {
      if (isCurrentComposer(sourceSessionId))
        toast.error(`Couldn’t ${codexPlanMode ? "exit" : "enter"} Plan mode. Try again.`);
    } finally {
      setPlanModeBusy(false);
    }
  };
  // "@"-mention is a drill-down file/folder browser. The token after "@"
  // doubles as a path: text up to the last "/" is the directory being
  // browsed; text after it filters that directory's entries. Opening a
  // folder rewrites the token to "<dir>/" so the menu re-lists it — that
  // is how nested files are reached (recursion via navigation, mirroring
  // the terminal's git-tracked walk). At any level the user can attach a
  // single file or the whole folder.
  const { dir: mentionDir, filter: mentionFilter } = parseMentionToken(mention?.query ?? "");
  // Root listing reuses the gate's useWorkspaceAllFiles; a sub-directory
  // uses the lazy per-dir hook (disabled — null path — at the root). Both
  // return files AND directories with a ``type`` discriminator.
  const mentionDirQuery = useWorkspaceDirectory(
    conversationId ?? undefined,
    mentionEnabled && mention && mentionDir ? mentionDir : null,
  );
  const mentionSourceEntries: WorkspaceFile[] = mentionDir
    ? (mentionDirQuery.data ?? [])
    : (workspaceFilesQuery.data?.data ?? []);
  // Folders first, filtered by the typed segment, capped (see rankMentionEntries).
  const mentionEntries: WorkspaceFile[] =
    mentionEnabled && mention ? rankMentionEntries(mentionSourceEntries, mentionFilter) : [];
  const mentionListing = mentionDir ? mentionDirQuery : workspaceFilesQuery;
  const mentionListingPending =
    mentionEnabled &&
    mention != null &&
    !mentionEntries.length &&
    (mentionListing.isLoading ||
      mentionListing.isFetching ||
      (!mentionDir && (mentionEnvironment.isLoading || mentionEnvironment.isFetching)));

  // Shared selection/chip/keyboard glue (see useMentionBrowser). The token
  // state and the data source above stay here; everything stateful is shared
  // so this composer and the launcher can't drift. ``setText`` also flags the
  // draft dirty so attach/drill participate in draft persistence.
  const {
    mentionIndex,
    mentionedItems,
    setMentionedItems,
    attachMention,
    attachReference,
    openMentionDir,
    removeMentionedItem,
    handleKeyDown: handleMentionKeyDown,
    updateMention,
    onSelectionChange: onMentionSelectionChange,
    dismiss: dismissMention,
    onBlur: onMentionBlur,
  } = useMentionBrowser({
    referenceDraftKey: conversationId ?? undefined,
    mention,
    setMention,
    mentionEntries,
    text: value,
    setText: (next) => {
      setValue(next);
      dirtyRef.current = true;
    },
    textareaRef,
    isMobile,
  });

  const mentionedItemsRef = useRef(mentionedItems);
  mentionedItemsRef.current = mentionedItems;
  // Depends on mentionedItems (from the hook above), so it's computed here.
  const hasDraft = fullText.trim().length > 0 || files.length > 0 || mentionedItems.length > 0;
  const showInterruptButton =
    isWorking &&
    (!hasDraft ||
      hasPendingElicitation ||
      isTempConvId(conversationId) ||
      hasPendingInitialMessage);

  // Drain externally-queued attachments (file viewer "Attach to agent") into
  // the local mention chips, deduping against what's already tagged, then
  // clear the store queue so they aren't re-applied. Placed after
  // ``useMentionBrowser`` since it owns ``setMentionedItems``.
  useEffect(() => {
    if (pendingComposerAttachments.length === 0) return;
    setMentionedItems((prev) => {
      // Dedup against already-tagged chips AND within this batch (accumulate
      // into ``seen`` as we go) so a duplicated queue can't double-apply.
      const seen = new Set(prev.map(composerAttachmentKey));
      const fresh: MentionItem[] = [];
      for (const a of pendingComposerAttachments) {
        const k = composerAttachmentKey(a);
        if (seen.has(k)) continue;
        seen.add(k);
        fresh.push(a);
      }
      return fresh.length > 0 ? [...prev, ...fresh] : prev;
    });
    useChatStore.getState().clearPendingComposerAttachments();
    textareaRef.current?.focus();
    // Defense-in-depth against the cross-session leak: if the composer unmounts
    // while an entry is still queued (route change, panel close, the
    // loading-conversation gate during a session switch), clear the queue so
    // the next-mounted composer doesn't drain a stale chip. ``switchTo`` also
    // resets the queue, but this closes the non-switch unmount paths too.
    return () => useChatStore.getState().clearPendingComposerAttachments();
    // setMentionedItems is a stable useState setter (from useMentionBrowser).
  }, [pendingComposerAttachments, setMentionedItems, useChatStore]);

  // Restore the text (and attachments) of a send that failed, so the user can
  // fix and resend instead of retyping. The composer is empty in the normal
  // case — `submit` clears it optimistically — so only fill it when the user
  // hasn't already started something new; their in-progress text wins. Files
  // are re-validated on the way in: when the upload itself was what failed
  // (a 415 on an unsupported type), re-arming the same file would only fail
  // again, so it's dropped with the same inline reason a fresh attach gives.
  useEffect(() => {
    if (failedSendDraft === null) return;
    if (failedSendDraft.conversationId !== conversationId) return;
    // Wait for the draft-restore effect to settle this conversation's text
    // into value/files. Reading the refs mid-switch would see the PREVIOUS
    // conversation's draft and wrongly conclude the user is mid-sentence,
    // dropping the failed message on the way back to the session it failed in.
    if (settledConversationId !== conversationId) return;
    // Re-check live delivery and preserve any newer input before consuming the failure.
    const submitted = submittedDraftRef.current;
    const ownSubmission =
      submitted !== null &&
      submitted.owner === conversationId &&
      submitted.outgoing === failedSendDraft.text;
    // A refusal saved while this pane was closed can already be in the
    // restored composer. Match the exact Files, including replacements.
    const saved = getSessionDraft(failedSendDraft.conversationId);
    const alreadyRestored =
      failedSendDraft.locallyAdmitted &&
      saved?.files === failedSendDraft.files &&
      valueRef.current === failedSendDraft.text &&
      filesRef.current.length === failedSendDraft.files.length &&
      filesRef.current.every((file, index) => file === failedSendDraft.files[index]) &&
      JSON.stringify(replyDraftRef.current) === JSON.stringify(failedSendDraft.replyDraft);
    const retained =
      alreadyRestored ||
      (!failedSendDraft.locallyAdmitted && ownSubmission && submitted.unchanged());
    const failed = takeFailedSendDraft(
      failedSendDraft.conversationId,
      !retained &&
        (valueRef.current !== "" ||
          draft.quotes.length > 0 ||
          filesRef.current.length > 0 ||
          mentionedItemsRef.current.length > 0),
      ownSubmission || failedSendDraft.locallyAdmitted,
    );
    if (!failed || retained) return;
    pendingFailedSendRestore.current = failed.stableId
      ? { stableId: failed.stableId, draft }
      : null;
    replaceText(failed.text, failed.replyDraft);
    textareaRef.current = tailTextareaRef.current;
    dirtyRef.current = true;
    if (failed.files.length > 0) {
      const accepted = attachmentsRef.current.replaceFiles(failed.files);
      const restored = useChatStore.getState().restoredSendDraft;
      if (
        accepted.length !== failed.files.length &&
        restored?.stableId === failed.stableId &&
        restored
      ) {
        useChatStore.setState({
          pendingRetryStableId: null,
          restoredSendDraft: { ...restored, files: accepted },
        });
      }
    }
    if (focusedRef.current && !isMobileRef.current) textareaRef.current?.focus();
  }, [failedSendDraft, conversationId, settledConversationId, replaceText, draft, useChatStore]);

  // Retract a restored failed-send draft once its send proves delivered (its
  // committed item arrived over the stream or a reconnect snapshot). Edits win:
  // the text is cleared only while it is exactly what the restore put there.
  useEffect(() => {
    if (restoredSendDraft === null || !restoredSendDraft.delivered) return;
    if (restoredSendDraft.conversationId !== conversationId) return;
    if (settledConversationId !== conversationId) return;
    // Delivery can interrupt the queued text restore with a store render.
    // Wait for the local draft update before deciding whether the user edited it.
    const pending = pendingFailedSendRestore.current;
    if (pending?.stableId === restoredSendDraft.stableId && pending.draft === draft) return;
    pendingFailedSendRestore.current = null;
    useChatStore.setState({ restoredSendDraft: null });
    const expected = serializeReplyDraft(
      restoreReplyDraft(restoredSendDraft.text, restoredSendDraft.replyDraft),
    );
    const filesUnedited =
      filesRef.current.length === restoredSendDraft.files.length &&
      filesRef.current.every((f) => restoredSendDraft.files.includes(f));
    if (valueRef.current !== expected || !filesUnedited || mentionedItemsRef.current.length) return;
    replaceText("");
    attachmentsRef.current.replaceFiles([]);
    dirtyRef.current = false;
    if (conversationId) setSessionDraft(conversationId, { text: "", files: [] });
  }, [restoredSendDraft, conversationId, settledConversationId, replaceText, draft, useChatStore]);

  /**
   * Execute a slash command by name + optional argument string.
   * Clears the input and error state on success (or sets an error on
   * bad usage). Returns ``true`` when the command was recognised.
   */
  const executeSlashCommand = (cmd: string, arg: string): boolean => {
    switch (cmd) {
      case "/new": {
        if (arg) {
          setCommandError("/new does not accept arguments");
          return true;
        }
        dirtyRef.current = true;
        setValue("");
        setCommandError(null);
        onNewSession();
        return true;
      }
      case "/clear": {
        if (!showClear) {
          setCommandError("/clear is not supported for this agent type");
          return true;
        }
        if (arg) {
          setCommandError("/clear does not accept arguments");
          return true;
        }
        dirtyRef.current = true;
        setValue("");
        setCommandError(null);
        void useChatStore
          .getState()
          .clearContext()
          .catch(notifyCommandFailure("Couldn’t clear the session context. Try again."));
        return true;
      }
      case "/compact": {
        if (!showCompact) {
          setCommandError("/compact is not supported for this agent type");
          return true;
        }
        if (
          (sessionHarness === "codex-native" ||
            sessionHarness === "claude-sdk" ||
            sessionHarness === "pi-native") &&
          arg
        ) {
          const harnessName = {
            "codex-native": "Codex",
            "pi-native": "Pi",
            "claude-sdk": "Claude SDK",
          }[sessionHarness];
          setCommandError(`/compact does not accept arguments for ${harnessName}`);
          return true;
        }
        const chat = useChatStore.getState();
        if (
          sessionHarness === "codex-native" &&
          (chat.status === "streaming" || chat.sessionStatus === "running") &&
          !shouldQueueSend(
            chat.conversationId,
            chat.status,
            chat.sessionStatus,
            chat.queuedMessages,
            readAlwaysSteer(),
          )
        ) {
          toast.error("Compact is disabled while a chat is in progress", { richColors: true });
          return true;
        }
        setCommandError(null);
        if (
          sessionHarness === "claude-native" ||
          sessionHarness === "claude-sdk" ||
          sessionHarness === "codex-native" ||
          sessionHarness === "pi-native"
        ) {
          // Use the message queue; the store dispatches SDK, Codex and Pi as controls.
          const command = arg ? `/compact ${arg}` : "/compact";
          if (queueSubmitPendingRef.current.has(draftConversationIdRef.current)) return true;
          appendEntry(command);
          sendComposerDraft(command, { compact: true });
          return true;
        }
        dirtyRef.current = true;
        setValue("");
        void useChatStore
          .getState()
          .compact()
          .catch(notifyCommandFailure("Couldn’t compact the session context. Try again."));
        return true;
      }
      case "/effort": {
        if (!showEffort) return false;
        // The slash reset remains available even when a picker offers a literal "default".
        const reset = arg === "default";
        if (!reset && !effortLevels.includes(arg)) {
          setCommandError(`Usage: /effort ${[...effortLevels, "default"].join(" | ")}`);
          return true;
        }
        const level = reset ? null : arg;
        dirtyRef.current = true;
        setValue("");
        setCommandError(null);
        void useChatStore
          .getState()
          .setEffort(level)
          .catch((error) => notifyCommandFailure(configChangeError("reasoning effort", error))());
        return true;
      }
      case "/model": {
        // Accept both bare and provider-qualified model IDs.
        if (!showModel) return false;
        const target = arg.trim();
        if (!target) {
          const { sessionModelOverride, llmModel } = useChatStore.getState();
          const current = sessionModelOverride
            ? `${sessionModelOverride} (override)`
            : (llmModel ?? "agent default");
          setCommandError(
            `Model: ${current}\nUsage: /model <name>${supportsModelReset ? " | default" : ""}`,
          );
          return true;
        }
        const reset =
          target === "default" ||
          (!codexModelOptions.some((row) => row.id === target) &&
            ["default", "off", "reset"].includes(target.toLowerCase()));
        if (reset && !supportsModelReset) {
          setCommandError(
            "This session does not support resetting the model. Choose a model with /model <name>.",
          );
          return true;
        }
        dirtyRef.current = true;
        setValue("");
        setCommandError(null);
        // Confirmation is a durable `[System: model changed to X]` note the
        // server appends to the transcript (see _persist_model_change_note) —
        // not a transient composer hint.
        // Native reported-model sessions additionally show the pending
        // indicator until the harness's own report settles the ask.
        const store = useChatStore.getState();
        const harness = store.sessionHarness;
        const model = reset ? null : target;
        const clearEffort =
          modelPickerKind === "codex" &&
          incompatibleEffort(codexModelOptions, model, store.sessionReasoningEffort);
        void store
          .setModel(model, {
            expectConfirmation: harness === "claude-native" || harness === "codex-native",
            ...(clearEffort && { reasoningEffort: null }),
          })
          .then(() => {
            if (clearEffort && isCurrentComposer(conversationId)) toast.info(effortResetMessage);
          })
          .catch((error) => notifyCommandFailure(configChangeError("the model", error))());
        return true;
      }
      case "/context": {
        const state = useChatStore.getState();
        const { contextWindow, llmModel, sessionModelOverride, tokensUsed, blocks } = state;
        const lines: string[] = [];
        if (sessionModelOverride) lines.push(`Model: ${sessionModelOverride} (override)`);
        else if (llmModel) lines.push(`Model: ${llmModel}`);
        // contextWindow > 0 keeps a zero window out of the division (0/0 → "NaN%").
        if (tokensUsed != null && contextWindow != null && contextWindow > 0) {
          const pct = Math.min(tokensUsed / contextWindow, 1);
          const filled = Math.round(pct * 20);
          const bar = "█".repeat(filled) + "░".repeat(20 - filled);
          const pctStr = (pct * 100).toFixed(1);
          lines.push(
            `${tokensUsed.toLocaleString()} / ${contextWindow.toLocaleString()} tokens (${pctStr}%)`,
          );
          lines.push(bar);
        } else if (tokensUsed != null) {
          lines.push(`${tokensUsed.toLocaleString()} tokens`);
          lines.push("(Context window size unknown)");
        } else {
          lines.push("No usage data yet — send a message first.");
        }
        lines.push(`Items in context: ${blocks.length}`);
        setCommandError(lines.join("\n"));
        return true;
      }
      case "/mcp":
        if (arg) setCommandError("Usage: /mcp");
        return true;
      case "/help": {
        const lines = Object.entries(slashCommands).map(([name, desc]) => `${name} — ${desc}`);
        setCommandError(lines.join("\n"));
        return true;
      }
      default:
        setCommandError(
          `Unknown command: ${cmd}. Available: ${Object.keys(slashCommands).join(", ")}`,
        );
        return false;
    }
  };

  const completeMenuSelection = (cmd: string) => {
    const completion = slashCompletion.complete(cmd);
    setValue(completion.text);
    dirtyRef.current = true;
  };

  // Skills insert at the caret; Enter/click executes standalone no-argument built-ins.
  const applyMenuSelection = (cmd: string) => {
    if (cmd === "/mcp" && !slashCompletion.inline) {
      setValue("/mcp");
      dirtyRef.current = true;
      return;
    }
    if (slashCompletion.inline || slashCommandsWithArgs.has(cmd)) {
      completeMenuSelection(cmd);
    } else {
      // Execute immediately — no argument needed.
      // /compact clears its draft only after the busy guard accepts it.
      if (cmd !== "/compact") setValue("");
      setCommandError(null);
      executeSlashCommand(cmd, "");
    }
  };

  const skillCommands = useMemo(
    () =>
      Object.fromEntries(
        skills.map((skill) => [`${skillPrefix}${skill.name}`, skillMenuDescription(skill)]),
      ),
    [skills, skillPrefix],
  );
  const skillLabels = useMemo(() => skillDisplayNames(skills, skillPrefix), [skills, skillPrefix]);
  const selectedAgent = agents?.find((agent) => agent.id === boundAgentId);
  const composerServerInfo = useServerInfo();
  const registryEnabled =
    composerServerInfo !== "loading" && !!composerServerInfo.enabled_connections?.includes("mcp");
  const hasRegistryServers =
    registryEnabled &&
    (selectedAgent?.mcp_servers ?? []).some((server) => server.transport === "registry");
  // Load account state only while `/mcp` shows registry rows.
  const registryCatalog = useMcpRegistryCatalog(mcpPanelRequested && hasRegistryServers);
  const registrySignIn = useRegistrySignIn(registryCatalog.refresh);
  const { signIn: signInToRegistryService, clearError: clearRegistrySignInError } = registrySignIn;
  const onMcpSignIn = useCallback(
    (name: string) => {
      const service = registryCatalog.services.find((s) => s.id === name);
      if (service) void signInToRegistryService(service);
    },
    [registryCatalog.services, signInToRegistryService],
  );
  // Both can be true at once (an unreachable host and an unreadable catalog).
  const mcpServersStatus =
    [
      hostMcpStatus,
      hasRegistryServers && registryCatalog.error
        ? "Couldn’t check MCP service connections."
        : undefined,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const mcpServers = useMemo(() => {
    const byName = new Map<string, McpServerRow>(
      (hostMcpQuery.data ?? [])
        .filter((server) => server.harness === hostMcpHarness)
        .map((server) => [
          server.name,
          {
            name: server.name,
            description:
              [server.plugin && `${server.plugin} plugin`, server.url_host]
                .filter(Boolean)
                .join(" · ") || undefined,
            connection:
              server.auth_status === "connected"
                ? "connected"
                : server.auth_status === "sign_in_required"
                  ? "sign-in-required"
                  : undefined,
            // No URL means the state is still worth showing, with nothing to click.
            // The scheme is enforced host-side and again at the frame decoder; this
            // is the last gate before it becomes an href.
            signIn: HOST_SIGN_IN_URL_RE.test(server.sign_in_url ?? "")
              ? { kind: "url", url: server.sign_in_url! }
              : undefined,
          },
        ]),
    );
    const catalogLoaded = !registryCatalog.loading && !registryCatalog.error;
    for (const server of selectedAgent?.mcp_servers ?? []) {
      // A shared name is not a shared endpoint, so an agent server claims none of
      // the host's account state: its Sign in could point at the wrong service.
      const row: McpServerRow = {
        name: server.name,
        description: server.description ?? byName.get(server.name)?.description,
      };
      // Only a read from this open: a stale row would offer a needless popup.
      if (hasRegistryServers && server.transport === "registry" && catalogLoaded) {
        const service = registryCatalog.services.find((s) => s.id === server.name);
        if (service) {
          row.description = service.description || row.description;
          row.connection = service.connected ? "connected" : "sign-in-required";
          if (!service.connected) {
            // A token has to be typed, which the panel has no room for.
            row.signIn =
              service.auth === "bearer"
                ? { kind: "settings", href: "/settings/mcp" }
                : { kind: "inline" };
          }
        } else {
          row.connection = "unavailable";
        }
      }
      byName.set(server.name, row);
    }
    return [...byName.values()];
  }, [
    hasRegistryServers,
    hostMcpHarness,
    hostMcpQuery.data,
    registryCatalog.error,
    registryCatalog.loading,
    registryCatalog.services,
    selectedAgent?.mcp_servers,
  ]);

  const slashCompletionCommands = mcpPanelRequested
    ? { "/mcp": BUILTIN_SLASH_COMMANDS["/mcp"]! }
    : slashCommands;

  // Complete the token at the caret; inline suggestions only insert skills.
  const slashCompletion = useSlashCompletion({
    text: value,
    commands: slashCompletionCommands,
    skills: skillCommands,
    labels: skillLabels,
    textareaRef,
    prefix: skillPrefix,
    status: skillsStatus,
    mobile: isMobile,
    mobileEnterCompletes: false,
    escapeClearsOnlyWithContent: true,
    allowOpen: inputFocused && draft.quotes.length === 0 && files.length === 0,
    onSelect: applyMenuSelection,
    onTabComplete: completeMenuSelection,
    clearText: () => setValue(""),
  });
  const showMcpServers = mcpPanelRequested && !slashCompletion.inline;
  // Clear on both edges: a popup that rejects after the panel closes would
  // otherwise greet the next open with a stale message.
  useEffect(() => {
    clearRegistrySignInError();
  }, [showMcpServers, clearRegistrySignInError]);

  // Auto-grow the textarea from 1 row up to 10 rows, then let it scroll.
  // Growth stays in the flex column so the transcript viewport ends where the
  // composer begins instead of letting the card cover visible output.
  // The onGrowth pin re-locks the transcript bottom in the same task as the
  // height change, before any paint — see the prop doc on ComposerProps.
  const onGrowthRef = useRef(onViewportShrinkPinScroll);
  useLayoutEffect(() => {
    onGrowthRef.current = onViewportShrinkPinScroll;
  });
  // The hook measures on every keystroke, but growth only changes at line
  // wraps: skip the spacer re-measure and transcript pin while the box rests
  // at an unchanged height.
  const lastGrowthPxRef = useRef<number | null>(null);
  const onGrowth = useCallback((px: number) => {
    if (lastGrowthPxRef.current === px) return;
    lastGrowthPxRef.current = px;
    onGrowthRef.current?.();
  }, []);
  useAutoGrowTextarea(tailTextareaRef, draft.text, draft.quotes.length ? Infinity : 10, onGrowth);

  // Scope recall to the active conversation so ArrowUp surfaces only this
  // chat's prompts, not the last thing typed in any other chat.
  const { appendEntry, recallPrevious, recallNext, resetCursor } = usePromptHistory(conversationId);
  // Allow continued navigation through recalled entries with quote cards.
  // User edits and quote changes leave recall mode.
  const recallingRef = useRef(false);

  useEffect(() => {
    if (!conversationId) return;
    return registerQuoteDestination(
      conversationId,
      (addition, trailingGap) => {
        editText(null, (current) => appendDraftText(current, addition, trailingGap));
        dirtyRef.current = true;
        textareaRef.current = tailTextareaRef.current;
        if (focusedRef.current) tailTextareaRef.current?.focus();
      },
      (quote, source) => {
        appendQuote(quote, source);
        dirtyRef.current = true;
        textareaRef.current = tailTextareaRef.current;
        if (focusedRef.current) tailTextareaRef.current?.focus();
      },
    );
  }, [conversationId, editText, appendQuote]);

  const startSubchat = (seed?: SessionDraft, moveCommand = false) => {
    const sourceId = composerSessionId;
    if (!sourceId || disabled || isReadOnly || draftConversationIdRef.current !== sourceId) return;
    const history = useChatStore.getState();
    const boundaryId =
      history.conversationId === sourceId ? subchatBoundary(history.blocks, history) : undefined;
    if (boundaryId === undefined) {
      setCommandError(SUBCHAT_HISTORY_UNAVAILABLE);
      return;
    }
    const capturedText = valueRef.current;
    const capturedReply = JSON.stringify(replyDraftRef.current);
    const capturedFiles = filesRef.current;
    const capturedMentions = mentionedItemsRef.current;
    const preamble = buildMentionPreamble(
      capturedMentions.filter((item) => !item.reference),
      sessionHarness,
    );
    let childDraft = seed ?? { text: fullText, replyDraft: storedReplyDraft, files };
    if (preamble) {
      const reply = childDraft.replyDraft;
      if (reply?.quotes.length) {
        const next = {
          ...reply,
          quotes: reply.quotes.map((quote, index) =>
            index === 0 ? { ...quote, before: preamble + quote.before } : quote,
          ),
        };
        childDraft = { ...childDraft, text: serializeReplyDraft(next), replyDraft: next };
      } else childDraft = { ...childDraft, text: preamble + childDraft.text };
    }
    const hasChildInput = !!(childDraft.text.trim() || childDraft.files.length);
    const stillHasChildDraft = (childId: string) => {
      const retained = getSessionDraft(childId);
      if (!retained) return !hasChildInput;
      return (
        retained.text === childDraft.text &&
        JSON.stringify(retained.replyDraft) === JSON.stringify(childDraft.replyDraft) &&
        retained.files.length === childDraft.files.length &&
        retained.files.every((file, index) => file === childDraft.files[index])
      );
    };
    let submitted = false;
    const wantsFocus = !hasChildInput || seed === undefined;
    const canFocus = wantsFocus && !isMobile ? composerFocus?.capture?.() : undefined;
    const request = openDurableSubchat({
      sourceId,
      boundaryId,
      draft: childDraft,
      openConversation: (id, options) => {
        const focus =
          canFocus?.() &&
          composerMounted.current &&
          focusedRef.current &&
          draftConversationIdRef.current === sourceId;
        if (canFocus && !focus) return;
        if (workbench) {
          workbench.openConversation(
            id,
            wantsFocus && composerFocus?.capture
              ? { ...options, focusComposer: focus ? "side-chat" : false }
              : options,
          );
        } else {
          if (focus) composerFocus?.requestSideChat?.(id);
          chatApplication.getState().openSideChatWithDraft(id, "", sourceId);
        }
      },
      beforeOpen: ({ id, agentId }) => {
        if (!moveCommand || !hasChildInput || !stillHasChildDraft(id)) return;
        const text = deliverInlineMentions(childDraft.text, sessionHarness);
        setSessionDraft(id, { text: "", files: [] });
        submitted = true;
        void chatApplication.getState().send(text, agentId, childDraft.files, {
          pinnedConversationId: id,
          replyDraft: childDraft.replyDraft,
        });
      },
    });
    if (!request) return;
    setSubchatBusy(true);
    setCommandError(null);
    void request
      .then((childId) => {
        // Recovery may reopen a child's older draft; keep newer parent input.
        if (!submitted && !stillHasChildDraft(childId)) return;
        // A pending fork must never clear newer edits or another conversation's draft.
        if (
          !moveCommand ||
          !composerMounted.current ||
          draftConversationIdRef.current !== sourceId ||
          valueRef.current !== capturedText ||
          JSON.stringify(replyDraftRef.current) !== capturedReply ||
          filesRef.current !== capturedFiles ||
          mentionedItemsRef.current !== capturedMentions
        )
          return;
        dirtyRef.current = true;
        replaceText("");
        clearAttachments();
        setMentionedItems([]);
        setMention(null);
        setSessionDraft(sourceId, { text: "", files: [] });
      })
      .catch(notifyCommandFailure("Couldn’t create the subchat. Try again."))
      .finally(() => {
        if (composerMounted.current) setSubchatBusy(false);
      });
  };

  const replyQuoteInsertedRef = useRef(false);
  useImperativeHandle(ref, () => ({
    appendReplyQuote(text, anchor) {
      if (disabled || isReadOnly || unreachable || composerLockedByBtw || !text.trim()) return;
      const position = emptyReplyLine(textareaRef.current);
      appendQuote(text, anchor && { ...anchor, sameChat: true }, position);
      if (!position?.textId) textareaRef.current = tailTextareaRef.current;
      dirtyRef.current = true;
      replyQuoteInsertedRef.current = true;
      setCommandError(null);
      dismissMention();
      resetCursor();
      recallingRef.current = false;
    },
    startSideChat(selectedText) {
      if (workbench) {
        if (!selectedText.trim()) return;
        const quoted = appendReplyQuote({ text: "" }, selectedText);
        startSubchat({
          text: serializeReplyDraft(quoted),
          replyDraft: snapshotReplyDraft(quoted),
          files: [],
        });
        return;
      }
      // Quote in the visible side chat, or open a pending tab immediately.
      // A pending tab creates its fork only when the user sends.
      const sourceId = useChatStore.getState().conversationId;
      if (disabled || isReadOnly || unreachable || sourceId === null || !selectedText.trim()) {
        return;
      }
      const store = useChatStore.getState();
      const target = store.sideChatSelectionTarget;
      if (target?.parentId === sourceId) {
        insertQuoteDraft(target.childId, selectedText, true);
      } else {
        store.openSideChatWithDraft(newPendingSideChatId(), selectedText, sourceId);
      }
    },
  }));

  useEffect(() => {
    const ask = (event: Event) => {
      const annotation = (event as CustomEvent<FileAnnotation>).detail;
      if (
        !annotation ||
        annotation.conversationId !== composerSessionId ||
        disabled ||
        isReadOnly ||
        unreachable
      )
        return;
      appendQuote(
        `Annotation from ${annotation.path}\n\n${annotation.text}${annotation.workspaceRoot ? `\n\nWorkspace: ${annotation.workspaceRoot}` : ""}${annotation.workspaceId ? `\nSource workspace: ${annotation.workspaceId}` : ""}${annotation.hostId ? `\nSource machine: ${annotation.hostId}` : ""}`,
      );
      dirtyRef.current = true;
      replyQuoteInsertedRef.current = true;
      textareaRef.current = tailTextareaRef.current;
    };
    window.addEventListener(FILE_ANNOTATION_EVENT, ask);
    return () => window.removeEventListener(FILE_ANNOTATION_EVENT, ask);
  }, [composerSessionId, disabled, isReadOnly, unreachable, appendQuote]);

  // Apply the caret after the updated draft has rendered and auto-grown.
  useLayoutEffect(() => {
    if (!replyQuoteInsertedRef.current) return;
    replyQuoteInsertedRef.current = false;
    const textarea = textareaRef.current;
    if (!textarea) return;
    if (focusedRef.current && !isMobileRef.current) textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(0, 0);
    if (textarea === document.activeElement) revealTextareaCaret(textarea);
    else if (!textarea.value && textarea === tailTextareaRef.current && textarea.parentElement)
      textarea.parentElement.scrollTop = textarea.parentElement.scrollHeight;
    onGrowthRef.current?.();
  });

  // Files dropped anywhere in the chat column attach here, not just on the
  // composer box. Scoped to the column so the sidebar and workspace rail keep
  // their own drag behavior; with no such ancestor the card is the target.
  const [dropTarget, setDropTarget] = useState<HTMLElement | null>(null);
  const [composerCard, setComposerCard] = useState<HTMLDivElement | null>(null);
  const bindComposerCard = useCallback((el: HTMLDivElement | null) => {
    setComposerCard(el);
    setDropTarget(el?.closest<HTMLElement>("[data-chat-surface]") ?? el);
  }, []);
  const isDragActive = useFileDropTarget(dropTarget, addFiles);

  const clearComposerAfterSend = (resetNativeInputSession: boolean) => {
    const textarea = textareaRef.current;
    if (resetNativeInputSession && textarea !== null) {
      // End the emptied text-input session so native keyboards drop predictions.
      textarea.focus({ preventScroll: true });
      textarea.value = "";
      textarea.setSelectionRange(0, 0);
      textarea.blur();
    } else if (textarea === document.activeElement) {
      tailTextareaRef.current?.focus({ preventScroll: true });
    }
    replaceText("");
    textareaRef.current = tailTextareaRef.current;
  };

  // Reserve /side before the harness arrives so it cannot become a parent message.
  const sideCommand = composerSessionId ? draft.text.trimStart().match(/^\/side(?:\s+|$)/i) : null;

  const submit = ({
    resetNativeInputSession = false,
  }: { resetNativeInputSession?: boolean } = {}) => {
    // The /btw overlay locks the composer — never send while it's open.
    if (
      composerLockedByBtw ||
      nativeComposer.dictating ||
      queueSubmitPendingRef.current.has(draftConversationIdRef.current)
    )
      return;
    const trimmed = deliverInlineMentions(fullText, sessionHarness).trim();
    if (sideCommand) {
      const child = { ...draft, text: draft.text.trimStart().slice(sideCommand[0].length) };
      startSubchat(
        { text: serializeReplyDraft(child), replyDraft: snapshotReplyDraft(child), files },
        true,
      );
      return;
    }
    if (
      slashCompletion.pendingCompletion &&
      !isNativeWrapper &&
      !draft.quotes.length &&
      !files.length &&
      !mentionedItems.length
    )
      return;

    // Allow send if there's text, attached files, OR "@"-tagged paths.
    if (
      (!trimmed && files.length === 0 && mentionedItems.length === 0) ||
      disabled ||
      sendDisabledReason !== null ||
      hasPendingElicitation
    )
      return;

    // A send is actually happening: report it for both pointer clicks (which
    // reach here via the form submit) and Enter-key sends. Placed after the
    // guard so guarded no-ops don't emit, matching the disabled Send button.
    trackClick("chat.composer.send", "button");

    // Slash command path: text that reads as "/name ..." (not a file path) or
    // invokes a known catalog skill by its full name, with no attachments.
    // Built-ins run locally; anything unhandled falls through to plaintext.
    const skill = onSendSlashCommand
      ? matchSlashCommandInvocation(trimmed, slashCommandNames)
      : null;
    if (
      draft.quotes.length === 0 &&
      (skill !== null || isSlashCommandText(trimmed)) &&
      files.length === 0 &&
      mentionedItems.length === 0
    ) {
      const parts = trimmed.split(/\s+/);
      const cmd = parts[0].toLowerCase();
      const arg = parts[1] ?? "";
      const sendSkill = (match: { command: string; args: string }) => {
        appendEntry(trimmed);
        onSendSlashCommand?.(match.command.slice(1), match.args);
        dirtyRef.current = true;
        setValue("");
        setCommandError(null);
      };
      // A multi-word catalog skill outranks a built-in that matches only its
      // first word: "/Help Desk summarize" invokes the skill, not /help.
      if (skill !== null && skill.command !== parts[0]) {
        sendSkill(skill);
        return;
      }
      // Bare "/model" when the session has a switchable model (claude-native):
      // sent as plaintext it would open Claude's interactive selector inside the
      // vendor TUI, which the web UI can't render — the session just blocks. Open
      // the composer's config gear modal (which owns the Model dropdown) instead
      // and let the user choose there. "/model <name>" takes the builtin route
      // below to setModel — the same write the modal makes.
      //
      // Runner-backed catalogs (now including claude-native) can arrive after
      // bind. Until rows exist, fall through to the builtin "/model" handler,
      // which surfaces the current model as a read-only hint instead of opening
      // a model-less modal. ("/model <name>" still routes to setModel there.)
      const canOpenModelPicker = codexModelOptions.length > 0;
      if (cmd === "/model" && !arg && showModels && canOpenModelPicker) {
        dirtyRef.current = true;
        setValue("");
        setCommandError(null);
        setPickerOpenNonce((n) => n + 1);
        return;
      }
      // /btw is a built-in for menu/autocomplete purposes only — it is NOT
      // executed locally. It must reach the vendor TUI as plaintext so Claude
      // Code opens its side chat and the forwarder relays the answer to the
      // web overlay; fall through to the plaintext send path below.
      if (
        cmd !== "/btw" &&
        cmd !== "/side" &&
        cmd in BUILTIN_SLASH_COMMANDS &&
        cmd in slashCommands
      ) {
        executeSlashCommand(cmd, cmd === "/compact" ? trimmed.slice(parts[0].length).trim() : arg);
        return;
      }
      // Known skill on an in-process session: send a `slash_command` event so
      // the server resolves it. Native-terminal sessions have no
      // `onSendSlashCommand`; their vendor TUI loads the skill from plaintext.
      if (skill !== null) {
        sendSkill(skill);
        return;
      }
    }

    setCommandError(null);
    // Sending while a prior response is streaming is fine — the
    // server queues the message and delivers it to the running task
    // (or starts a fresh one once the current drains). Escape still
    // interrupts.
    if (trimmed) appendEntry(fullText, storedReplyDraft);
    sendComposerDraft(trimmed, { resetNativeInputSession });
  };

  function sendComposerDraft(
    trimmed: string,
    {
      resetNativeInputSession = false,
      compact,
    }: { resetNativeInputSession?: boolean; compact?: boolean },
  ) {
    // Native harnesses read @-tagged paths from workspace markers without uploading them.
    const mentionPreamble = buildMentionPreamble(mentionedItems, sessionHarness);
    const sendFiles = files.length > 0 ? files : undefined;
    const submittedOwner = draftConversationIdRef.current;
    const submittedText = valueRef.current;
    const submittedFiles = [...filesRef.current];
    const submittedReply = JSON.stringify(replyDraftRef.current);
    const submittedMentions = JSON.stringify(mentionedItemsRef.current);
    const published = publishedDraftRef.current;
    const submittedDraft =
      submittedOwner &&
      published?.text === submittedText &&
      published.files.length === submittedFiles.length &&
      published.files.every((file, index) => file === submittedFiles[index]) &&
      JSON.stringify(published.replyDraft) === submittedReply
        ? captureSessionDraft(submittedOwner, published)
        : undefined;
    if (submittedDraft) publishedDraftRef.current = submittedDraft;
    const revision = submittedDraft && composerDraftRevision(submittedDraft);
    if (revision) setSavingDraftRevision(revision);
    const unchanged = () =>
      draftConversationIdRef.current === submittedOwner &&
      (!submittedDraft || publishedDraftRef.current === submittedDraft) &&
      valueRef.current === submittedText &&
      filesRef.current.length === submittedFiles.length &&
      filesRef.current.every((file, index) => file === submittedFiles[index]) &&
      JSON.stringify(replyDraftRef.current) === submittedReply &&
      JSON.stringify(mentionedItemsRef.current) === submittedMentions;
    const clearSubmittedDraft = () => {
      if (submittedOwner) {
        const saved = getSessionDraft(submittedOwner);
        if (
          saved === (submittedDraft ?? published) &&
          saved?.text === submittedText &&
          saved.files.length === submittedFiles.length &&
          saved.files.every((file, index) => file === submittedFiles[index]) &&
          JSON.stringify(saved.replyDraft) === submittedReply &&
          JSON.stringify(saved.mentionedItems ?? []) === submittedMentions
        ) {
          setSessionDraft(submittedOwner, { text: "", files: [] });
        }
        if (draftConversationIdRef.current !== submittedOwner) return;
      }
      if (!unchanged()) return;
      dirtyRef.current = true;
      clearComposerAfterSend(resetNativeInputSession);
      clearAttachments();
      setMentionedItems([]);
      setMention(null);
    };
    let acceptance: void | Promise<boolean>;
    if (compact) {
      acceptance = revision ? onSend(trimmed, undefined, undefined, revision) : onSend(trimmed);
    } else if (draft.quotes.length > 0) {
      // Preserve authored whitespace and quote provenance, including mention markers.
      const outgoing = {
        ...draft,
        text: deliverInlineMentions(draft.text, sessionHarness),
        quotes: draft.quotes.map((quote, index) => ({
          ...quote,
          before:
            (index === 0 ? mentionPreamble : "") +
            deliverInlineMentions(quote.before, sessionHarness),
        })),
      };
      const text = serializeReplyDraft(outgoing);
      submittedDraftRef.current = { owner: submittedOwner, outgoing: text, unchanged };
      const reply = snapshotReplyDraft(outgoing);
      acceptance = revision
        ? onSend(text, sendFiles, reply, revision)
        : onSend(text, sendFiles, reply);
    } else {
      const message = isSlashCommandText(trimmed)
        ? trimmed
        : deliverInlineMentions(fullText, sessionHarness).trimEnd();
      const text = mentionPreamble + message;
      submittedDraftRef.current = { owner: submittedOwner, outgoing: text, unchanged };
      acceptance = revision
        ? onSend(text, sendFiles, undefined, revision)
        : onSend(text, sendFiles);
    }
    if (acceptance) {
      // Keep exactly this submission until its owner confirms the handoff.
      const pending: { steerAll?: () => void } = {};
      queueSubmitPendingRef.current.set(submittedOwner, pending);
      void acceptance
        .then((accepted) => {
          if (!accepted) return;
          clearSubmittedDraft();
          pending.steerAll?.();
        })
        .catch(() => {
          toast.error("Message could not be accepted. Your draft is still here.");
        })
        .finally(() => {
          queueSubmitPendingRef.current.delete(submittedOwner);
          if (revision)
            setSavingDraftRevision((current) => (current === revision ? undefined : current));
        });
    } else {
      clearSubmittedDraft();
      if (revision) setSavingDraftRevision(undefined);
    }
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (nativeComposer.active) return;
    if (showInterruptButton) {
      onStop();
      return;
    }
    submit({ resetNativeInputSession: true });
  };

  const applyRecall = (recalled: ComposerDraft, fromHistory = true) => {
    recallingRef.current = fromHistory;
    replaceText(recalled.text, recalled.replyDraft);
    textareaRef.current = tailTextareaRef.current;
    dirtyRef.current = true;
    if (!fromHistory) return;
    // Move the caret to the end after React applies the new value. Without
    // this, the browser leaves the caret at its previous index, which can
    // land mid-word and feels broken.
    queueMicrotask(() => {
      const target = tailTextareaRef.current;
      if (target) target.setSelectionRange(target.value.length, target.value.length);
    });
  };

  const composerEmptyForRecall =
    fullText.length === 0 && !draft.quotes.length && !files.length && !mentionedItems.length;
  const emptyForRecallRef = useRef(composerEmptyForRecall);
  emptyForRecallRef.current = composerEmptyForRecall;

  const recallQueuedMessage = async (queueId: string, fromHistory = false) => {
    const chat = useChatStore.getState();
    const row =
      chat.queuedMessages.find((message) => message.queueId === queueId) ??
      chat.recoveredMessages.find((message) => message.queueId === queueId);
    if (
      !row ||
      row.conversationId !== conversationId ||
      !canRecallQueuedMessage(queuedMessageForTarget(row, composerSession ?? undefined)) ||
      (fromHistory && row.awaitingReceipt && !row.interrupted) ||
      pendingQueueRecalls.current.has(conversationId)
    )
      return;
    const canRestore = () =>
      isCurrentComposer(conversationId) &&
      draftConversationIdRef.current === conversationId &&
      emptyForRecallRef.current;
    if (!canRestore()) return;
    pendingQueueRecalls.current.add(conversationId);
    try {
      let recalled: SessionDraft;
      // Interrupted follow-ups require an exclusive server claim even with a local FIFO.
      if (row.interrupted || serverOwnsMessageQueue()) {
        const loaded = await chat.loadQueuedMessageDraft(queueId);
        const current = useChatStore.getState();
        const currentRow = [...current.queuedMessages, ...current.recoveredMessages].find(
          (message) => message.queueId === queueId,
        );
        if (!loaded || currentRow !== row || !canRestore()) return;
        const claimed = row.interrupted
          ? await chat.deleteQueuedMessage(queueId, loaded)
          : await chat.deleteQueuedMessage(queueId);
        if (!claimed) return;
        if (!canRestore()) {
          // A new draft or navigation won the race with DELETE. Hold the original for review.
          chat.restoreQueuedMessages([
            { ...row, files: loaded.files, serverState: undefined, requiresRetry: true },
          ]);
          return;
        }
        recalled = loaded;
      } else if (
        row.serverState ||
        (row.serverContent &&
          row.serverContent.filter((block) => block.type !== "input_text").length !==
            (row.files?.length ?? 0))
      ) {
        toast.error("Reconnect to the server queue to edit this message.");
        return;
      } else {
        recalled = { ...row, files: row.files ?? [] };
        chat.dequeueMessage(queueId);
      }
      resetCursor();
      applyRecall(recalled, fromHistory);
      restoreFiles(recalled.files);
      textareaRef.current?.focus();
    } catch {
      if (isCurrentComposer(conversationId))
        toast.error("Couldn’t restore the queued message. Try again.");
    } finally {
      pendingQueueRecalls.current.delete(conversationId);
    }
  };

  const handleKeyDown = (
    e: KeyboardEvent<HTMLTextAreaElement>,
    {
      shouldSubmitFromKeyboard,
      shouldPreferSendOverCompletion,
      shouldSteerAllFromKeyboard,
    }: ComposerKeyIntent,
  ) => {
    // Mod+Enter (Mod+Shift+Enter when Mod+Enter is already the send chord)
    // steers everything: the draft, if any, is submitted first so it joins the
    // queue tail (or sends directly when idle), then every queued message is
    // sent into the running turn in FIFO order instead of draining one per idle.
    if (conversationId !== null && !hasPendingElicitation && shouldSteerAllFromKeyboard) {
      e.preventDefault();
      if (!mentionListingPending) submit();
      if (canSteer !== false || !isWorking) {
        // A browser-owned tail joins the shelf only after its draft transaction commits.
        const pending = queueSubmitPendingRef.current.get(conversationId);
        if (pending && !serverOwnsMessageQueue())
          pending.steerAll = () => steerAllQueuedMessages(conversationId);
        else steerAllQueuedMessages(conversationId);
      }
      return;
    }
    // "@"-mention menu navigation (shared useMentionBrowser) — mutually
    // exclusive with the slash menu below (a mention token can't also read as a
    // "/"-command). Takes priority over history recall and submission.
    if (!shouldPreferSendOverCompletion && handleMentionKeyDown(e)) return;

    if (shouldSubmitFromKeyboard && sideCommand && !mentionListingPending) {
      e.preventDefault();
      submit();
      return;
    }

    // Slash-completion menu keys (shared useSlashCompletion) — dismiss,
    // navigate, or complete; takes priority over history recall and
    // submission.
    if (slashCompletion.handleKey(e, { shouldPreferSendOverCompletion })) return;

    if (isPermissionModeCycleKey(e) && cyclePermissionMode()) {
      e.preventDefault();
      return;
    }

    // Mobile Enter behavior takes precedence over this desktop preference:
    // software-keyboard Enter inserts a newline and Send remains an explicit tap.
    if (shouldSubmitFromKeyboard) {
      e.preventDefault();
      // Avoid sending a partial path while its listing loads.
      if (mentionListingPending) return;
      if (!fullText.trim() && files.length === 0 && mentionedItems.length === 0) {
        if (
          e.repeat ||
          disabled ||
          isReadOnly ||
          unreachable ||
          composerLockedByBtw ||
          sendDisabledReason !== null ||
          hasPendingElicitation
        )
          return;
        // Read the live FIFO head: an idle flush may have consumed the rendered row.
        const chat = useChatStore.getState();
        const head = chat.queuedMessages.find(
          (message) => message.conversationId === conversationId,
        );
        if (head && (canSteer !== false || !isWorking)) chat.steerMessage(head.queueId);
        return;
      }
      submit();
      return;
    }
    // Esc dismisses the /btw sidechat overlay if open
    if (e.key === "Escape" && btwSidechat) {
      e.preventDefault();
      dismissBtwSidechat();
      return;
    }
    // Esc cancels an in-flight turn. When idle it's a no-op — clearing on
    // Esc destroys typed prompts with no undo (common muscle memory after
    // dismissing autocomplete suggestions).
    if (e.key === "Escape" && isWorking && !isReadOnly) {
      e.preventDefault();
      onStop();
      return;
    }
    // Up recalls only into a completely empty draft; ordinary arrows must never
    // replace authored text or quote cards. Down still exits an existing recall.
    // Recall is for UNmodified arrows only. Cmd/Ctrl+↑/↓ (switch session) and
    // Cmd/Alt+↑/↓ (jump between messages) are global window hotkeys meant to
    // fire even mid-compose; without this guard the recall below intercepts
    // them (replacing the draft) and the hotkeys appear broken in the composer.
    if (
      (draft.quotes.length === 0 || recallingRef.current) &&
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey
    ) {
      const ta = e.currentTarget;
      if (
        e.key === "ArrowUp" &&
        fullText.length === 0 &&
        draft.quotes.length === 0 &&
        ta.selectionStart === 0
      ) {
        // Empty-composer recall takes the last queued row before browsing history.
        if (composerEmptyForRecall) {
          const target = queuedMessages.findLast((m) => m.conversationId === conversationId);
          if (target !== undefined) {
            e.preventDefault();
            void recallQueuedMessage(target.queueId, true);
            return;
          }
        }
        const recalled = recallPrevious(fullText, storedReplyDraft);
        if (recalled !== null) {
          e.preventDefault();
          applyRecall(recalled);
        }
      } else if (e.key === "ArrowDown" && ta.selectionEnd === ta.value.length) {
        const recalled = recallNext();
        if (recalled !== null) {
          e.preventDefault();
          applyRecall(recalled);
        }
      }
    }
  };

  const editComposerText = (id: string | null, text: string) => {
    editText(id, text);
    dirtyRef.current = true;
    if (commandError !== null) setCommandError(null);
    if (attachmentError !== null) clearError();
    recallingRef.current = false;
    resetCursor();
  };

  const handleTextChange = (id: string | null, e: ChangeEvent<HTMLTextAreaElement>) => {
    slashCompletion.onSelectionChange(e.target);
    editComposerText(id, e.target.value);
    updateMention(
      e.target,
      id === null ? draft.text : draft.quotes.find((q) => q.id === id)?.before,
    );
  };

  const handleTextFocus = (id: string | null, element: HTMLTextAreaElement) => {
    textareaRef.current = element;
    focusText(id);
    dictation.noteFocus();
  };

  const placeholder = workspaceSwitching
    ? "Finish the workspace change before sending"
    : composerLockedByBtw
      ? "Side chat open — press Esc to close"
      : readOnlyReason !== null
        ? readOnlyReason
        : isReadOnly
          ? "You have read-only access to this session"
          : unreachable && sendDisabledReason === null
            ? "Session offline — reconnect below to continue"
            : hasPendingElicitation
              ? "Respond to the pending request above to continue"
              : disabled && sendDisabledReason === null
                ? "Waiting for agents…"
                : isStreaming || sessionStatus === "running"
                  ? (canSteer ?? readAlwaysSteer()) && !hasQueuedComposerMessages
                    ? "Send a follow-up — Esc to stop"
                    : "Send a follow-up (queued) — Esc to stop"
                  : subAgentLabel
                    ? subAgentLabel === "sub-agent"
                      ? "Message sub-agent…"
                      : `Message sub-agent ${subAgentLabel}…`
                    : "Send a message…";
  const turn = useChatStore((s) => s.activeResponse?.responseId);
  const effort = useSessionEffort();
  const routing = useChatStore((s) => costRoutingEligible && s.costControlModeOverride === "on");
  const canAttach = !disabled && !isReadOnly && !hasPendingElicitation && !composerLockedByBtw;
  const canSend = hasDraft && canAttach && sendDisabledReason === null;
  const nativePane = useNativeChatPane(composerSessionId, visible, focused);
  const nativeComposer = useNativeComposer({
    anchor: composerCard,
    input: tailTextareaRef,
    session: composerSessionId,
    host: composerSession?.hostId,
    agent: boundAgentId,
    harness: sessionHarness,
    draft,
    webFocused: inputFocused,
    paneFocused: focused,
    selectPane: () => {
      if (composerSessionId)
        workbench?.openConversation(composerSessionId, { mode: "tab", focusComposer: false });
    },
    placeholder,
    model: routing
      ? SMART_ROUTING_LABEL
      : [harnessLabel ?? "Session", (showModels || showEffort) && formatStatusEffortLabel(effort)]
          .filter(Boolean)
          .join(" · "),
    eligible:
      nativePane &&
      !embedded &&
      !loadingConversation &&
      settledConversationId === composerSessionId &&
      !disabled &&
      !isReadOnly &&
      !unreachable &&
      sendDisabledReason === null &&
      !composerLockedByBtw &&
      !subchatBusy &&
      !goalDialogOpen &&
      !mention &&
      !slashCompletion.open &&
      !draft.quotes.length &&
      !files.length &&
      !mentionedItems.length &&
      !pendingComposerAttachments.length &&
      failedSendDraft?.conversationId !== composerSessionId &&
      restoredSendDraft?.conversationId !== composerSessionId &&
      !isDragActive &&
      !attachmentError &&
      !commandError &&
      interruptPhase !== "unconfirmed" &&
      interruptPhase !== "ready" &&
      !(composerGit.prCount > 0 && openComposerGithubTab),
    canSend: canSend && !savingDraftRevision && !hasPendingInitialMessage,
    canAttach: canAttach && !savingDraftRevision,
    interrupt: showInterruptButton,
    canStop: isWorking && !interruptUnavailable,
    turn,
    current: () => {
      const live = useChatStore.getState();
      return (
        nativePane &&
        isCurrentComposer(composerSessionId) &&
        draftConversationIdRef.current === composerSessionId &&
        !live.loadingConversation &&
        !live.workspaceSwitching &&
        !live.btwSidechat &&
        live.failedSendDraft?.conversationId !== composerSessionId &&
        live.restoredSendDraft?.conversationId !== composerSessionId &&
        !live.pendingComposerAttachments.length &&
        live.boundAgentId === boundAgentId &&
        live.sessionHarness === sessionHarness &&
        live.activeResponse?.responseId === turn &&
        live.interruptRequest?.phase === interruptPhase &&
        hasPendingOwnElicitation(live.blocks, live.conversationId) === hasPendingElicitation
      );
    },
    edit: (text) => editComposerText(null, text),
    handoff: (input, previous) => {
      dictation.noteFocus();
      slashCompletion.onSelectionChange(input);
      updateMention(input, previous);
    },
    submit: () => {
      if (queueSubmitPendingRef.current.has(conversationId) || mentionListingPending) return false;
      submit();
      return true;
    },
    stop: onStop,
    addFiles,
    openModel: () => setPickerOpenNonce((n) => n + 1),
  });
  useFocusComposerHotkey(() => {
    if (!focusedRef.current || isMobileRef.current) return;
    if (nativeComposer.active) nativeComposer.focus();
    else textareaRef.current?.focus({ preventScroll: true });
  }, focused);
  const canWaitForEditable = focused && !isMobile && !isReadOnly && !composerLockedByBtw;
  useEffect(() => {
    const request = composerFocus?.request;
    if (!request || request.conversationId !== conversationId) return;
    if (nativeComposer.active && canWaitForEditable && composerFocus?.consume(request.id))
      nativeComposer.focus();
  }, [composerFocus, conversationId, canWaitForEditable, nativeComposer]);
  useLayoutEffect(() => {
    if (nativeComposer.height) onGrowthRef.current?.();
  }, [nativeComposer.height]);
  useRequestedComposerFocus(
    conversationId,
    tailTextareaRef,
    canWaitForEditable && !((disabled || unreachable) && sendDisabledReason === null),
    canWaitForEditable,
  );

  const approvalInPicker = hasSessionConfig({ showModels, showEffort });
  const approvalControl = (showClaudePermissionMode || showCodexApprovalMode) && (
    <ComposerPermissionPicker
      label="Permission mode"
      value={permissionLabel || "Permission mode"}
      description={
        permissionOptions.find((option) => option.value === selectedPermissionMode)?.description
      }
      appliesNextTurn={showCodexApprovalMode && isWorking}
      harness={sessionHarness}
      selectedValue={selectedPermissionMode}
      options={permissionOptions}
      disabled={!permissionControlInteractive || permissionPromptPending || configBusy}
      loading={permissionRequestPending}
      disabledReason={
        !isOwnerLevel(permissionLevel)
          ? "Only the session owner can change the permission mode"
          : permissionPromptPending
            ? "Answer the pending prompt to change permission mode"
            : undefined
      }
      onSelect={(mode) => void changePermission(mode)}
    />
  );

  return (
    <form
      onSubmit={handleSubmit}
      className="chat-composer-form relative px-6 pb-[max(20px,env(safe-area-inset-bottom))]"
    >
      {/* Hidden file input for the attach button */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={fileAccept}
        className="hidden"
        onChange={(e) => {
          if (e.target.files) {
            addFiles(Array.from(e.target.files));
            // Reset so the same file can be re-selected.
            e.target.value = "";
          }
        }}
      />
      {/* Drop cue, spanning the chat column this composer belongs to. */}
      <FileDropOverlay active={isDragActive} container={dropTarget} />
      {/* Queued messages and activity dock directly onto the composer card. */}
      <div className={cn("composer-shelf-stack mx-auto", COMPOSER_COLUMN_WIDTH)}>
        {/* Follow-ups held for this conversation drain in order when the agent goes idle. */}
        <QueuedMessagesStrip
          conversationId={conversationId}
          messages={composerQueuedMessages.map((message) =>
            queuedMessageForTarget(message, composerSession ?? undefined),
          )}
          recoveredMessages={composerRecoveries}
          onDelete={(queueId) => {
            if (composerRecoveries.some((row) => row.queueId === queueId)) {
              if (!conversationId || pendingQueueRecalls.current.has(conversationId)) return;
              void useChatStore.getState().deleteQueuedMessage(queueId);
            } else dequeueMessage(queueId);
          }}
          onEdit={composerEmptyForRecall ? recallQueuedMessage : undefined}
          onSteer={canSteer === false && isWorking ? undefined : steerMessage}
          onReorder={reorderQueuedMessage}
        />
        <ComposerAttentionShelf goal={goal} onOpenGoal={() => setGoalDialogOpen(true)} />
      </div>
      <ChatComposer
        keyboard={{ submitWithModEnter, preventsKeyboardSubmit }}
        ref={bindComposerCard}
        style={nativeComposer.cardStyle}
        className={cn("mx-auto", COMPOSER_COLUMN_WIDTH, nativeComposer.active && "invisible")}
        input={{
          ref: bindTailTextarea,
          value: draft.text,
          onChange: (e) => handleTextChange(null, e),
          onSelect: (e) => slashCompletion.onSelectionChange(e.currentTarget),
          onMentionSelectionChange,
          onFocus: (e) => {
            setInputFocused(true);
            handleTextFocus(null, e.currentTarget);
          },
          onKeyDown: handleKeyDown,
          onBlur: (event) => {
            // Menu rows preventDefault on mousedown so selecting one keeps focus.
            setInputFocused(false);
            onMentionBlur(event);
          },
          onPaste,
          onScroll: (e) => {
            // Keep the overlay's scroll position locked to the textarea's.
            if (backdropRef.current) backdropRef.current.scrollTop = e.currentTarget.scrollTop;
          },
          "aria-label": "Message the agent",
          "data-testid": embedded ? "side-chat-input" : undefined,
          "aria-keyshortcuts": nextFromSelected === null ? undefined : "Shift+Tab",
          placeholder,
          rows: 1,
          disabled:
            ((disabled || unreachable) && sendDisabledReason === null) ||
            isReadOnly ||
            composerLockedByBtw,
          "data-slash-command": composerIsCommand ? "true" : undefined,
          "data-has-draft": hasDraft ? "true" : undefined,
          className: cn(
            draft.quotes.length > 0 && "max-h-none overflow-y-hidden",
            // Hand glyph painting to the overlay while a command is drafted;
            // the caret stays visible via caret-foreground.
            composerIsCommand && "text-transparent caret-foreground",
          ),
        }}
        slots={{
          inputHint: nativeComposer.resume && (
            <Button type="button" variant="link" size="sm" onClick={nativeComposer.resume}>
              Use iOS composer
            </Button>
          ),
          inputPrefix:
            draft.quotes.length > 0 ? (
              <ReplyDraftBlocks
                quotes={draft.quotes}
                activeTextId={activeTextId}
                keyboard={{ submitWithModEnter, preventsKeyboardSubmit }}
                disabled={disabled || isReadOnly || unreachable || composerLockedByBtw}
                onGrowth={onViewportShrinkPinScroll}
                onMove={(id, target, offset) => {
                  moveQuote(id, target, offset);
                  resetCursor();
                  recallingRef.current = false;
                  dirtyRef.current = true;
                  dismissMention();
                }}
                onUndoMove={undoQuoteMove}
                onRemove={(id) => {
                  removeQuote(id);
                  resetCursor();
                  recallingRef.current = false;
                  textareaRef.current = tailTextareaRef.current;
                  dirtyRef.current = true;
                  dismissMention();
                }}
                inputFor={(quote) => ({
                  onChange: (e) => handleTextChange(quote.id, e),
                  onFocus: (e) => handleTextFocus(quote.id, e.currentTarget),
                  onBlur: onMentionBlur,
                  onMentionSelectionChange,
                  onKeyDown: handleKeyDown,
                  onPaste,
                  "data-has-draft": hasDraft ? "true" : undefined,
                })}
              />
            ) : undefined,
          beforeInput: (
            <>
              {/* Slash-command suggestions — floats above the composer box */}
              {slashCompletion.open && (
                <SlashCommandMenu
                  query={slashCompletion.query}
                  activeIndex={slashCompletion.index}
                  onSelect={applyMenuSelection}
                  commands={slashCompletion.commands}
                  builtinNames={slashCompletion.builtinNames}
                  labels={slashCompletion.labels}
                  skillsStatus={skillsStatus}
                  onRetrySkills={() => void refreshSkills()}
                  showMcpServers={showMcpServers}
                  mcpServers={mcpServers}
                  mcpServersStatus={mcpServersStatus}
                  mcpServersLoading={hostMcpQuery.isFetching}
                  mcpSettingsHref={mcpSettingsHref}
                  onMcpSignIn={onMcpSignIn}
                  mcpAuthorizingName={registrySignIn.authorizing}
                  mcpSignInError={
                    registrySignIn.error
                      ? { name: registrySignIn.error.id, message: registrySignIn.error.message }
                      : null
                  }
                />
              )}
              {mention && (
                <ComposerMentionMenu
                  query={mention.query}
                  onReference={attachReference}
                  onDismiss={dismissMention}
                  currentDir={mentionDir}
                  activeIndex={mentionIndex}
                  entries={mentionEntries}
                  loading={mentionListingPending}
                  onOpenDir={openMentionDir}
                  onAttach={attachMention}
                />
              )}
              {/* /btw side-chat overlay — transient question+answer panel,
            dismissed with Esc / ✕. Never persisted to the transcript. */}
              {btwSidechat && (
                <div className="border-b border-border bg-card/50 p-4 backdrop-blur-sm">
                  <div className="mb-3 flex items-start justify-between">
                    <h3 className="text-sm font-medium">Claude Quick Answer</h3>
                    <TooltipButton
                      type="button"
                      onClick={() => dismissBtwSidechat()}
                      className="rounded-full p-0.5 text-muted-foreground hover:text-foreground"
                      aria-label="Close side chat"
                    >
                      <XIcon className="size-4" />
                    </TooltipButton>
                  </div>
                  <div className="mb-2">
                    <p className="mb-1 text-xs text-muted-foreground">Question:</p>
                    <p className="text-sm">{btwSidechat.question}</p>
                  </div>
                  <div className="mb-2">
                    <p className="mb-1 text-xs text-muted-foreground">Answer:</p>
                    <div className="prose prose-sm dark:prose-invert max-w-none text-sm">
                      <FilePathAwareMessageResponse mode="static">
                        {btwSidechat.answer}
                      </FilePathAwareMessageResponse>
                    </div>
                  </div>
                  {btwSidechat.truncated && (
                    <p className="text-xs italic text-muted-foreground">Answer was truncated</p>
                  )}
                  <p className="mt-2 text-xs text-muted-foreground">Press Esc to close</p>
                </div>
              )}
              {/* Highlight overlay: a textarea can only paint its text one color, so
            to tint just the command or skill token we hide the textarea's own glyphs
            (text-transparent, caret kept visible) and render an aligned mirror
            behind it. Same box/typography so wrapping matches the textarea
            exactly. Only mounted while the draft is a command. */}
            </>
          ),
          inputBackdrop: composerIsCommand && (
            <div
              ref={backdropRef}
              aria-hidden
              data-testid="composer-highlight-overlay"
              className={cn(
                "composer-input-text pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words text-ui text-foreground",
                COMPOSER_TEXT_INSET_CLASS,
              )}
            >
              {(() => {
                const split = splitSlashCommand(value, slashCommandNames);
                if (!split) return value;
                return (
                  <>
                    {split.before}
                    <span className="text-brand-accent">{split.token}</span>
                    {split.after}
                  </>
                );
              })()}
            </div>
          ),
          attachments: (
            <>
              <div className="mx-3 hidden flex-wrap items-center gap-2 pb-2 has-[button,span]:flex">
                <ComposerPrLink
                  state={composerGit.githubState}
                  prCount={composerGit.prCount}
                  prNumber={composerGit.prNumber}
                  prNumberPrefix={composerGit.prNumberPrefix}
                  onOpen={openComposerGithubTab}
                />
              </div>
              {/* Pending attachments — image thumbnails (click to view) + file rows. */}
              <ComposerAttachments files={files} onRemove={removeFile} />
              {/* Rejected-attachment feedback: unsupported type or too large */}
              {attachmentError !== null && (
                <ComposerFeedbackRow tone="error">{attachmentError}</ComposerFeedbackRow>
              )}
              {/* "@"-mention chips — one per tagged workspace file/folder. Each is
            delivered as a "[Attached: <path>]" marker at send time. Ranged
            spans (from "Attach to agent") show their line range. */}
              <ComposerMentionChips
                items={mentionedItems}
                onRemove={removeMentionedItem}
                showLineRange
              />
              {/* Inline slash-command feedback: errors and /help output */}
              {commandError !== null && <ComposerFeedbackRow>{commandError}</ComposerFeedbackRow>}
              {interruptPhase === "unconfirmed" && conversationId && (
                <ComposerFeedbackRow tone="error">
                  {needsNativeTurn
                    ? "Active turn unavailable."
                    : "Interrupt could not be confirmed."}{" "}
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    onClick={() =>
                      void useChatStore.getState().stop(conversationId, false, "check")
                    }
                  >
                    Check active turn
                  </Button>
                </ComposerFeedbackRow>
              )}
              {interruptPhase === "ready" && (
                <ComposerFeedbackRow>
                  Active turn found.{" "}
                  <Button type="button" variant="link" size="sm" onClick={onStop}>
                    Retry Stop
                  </Button>
                </ComposerFeedbackRow>
              )}
            </>
          ),
        }}
        actions={{
          leading: (
            <>
              <ComposerAddMenu
                disabled={false}
                pendingLabel={
                  planModeBusy
                    ? "Updating plan mode"
                    : subchatBusy
                      ? "Starting side chat"
                      : undefined
                }
                attachDisabled={!canAttach}
                onAttach={() => fileInputRef.current?.click()}
                showGoal={showGoalControl || showClaudeGoalControl || showPollyCodexGoalControl}
                onGoal={() => setGoalDialogOpen(true)}
                goalDisabled={!composerSessionId || (!showGoalControl && isReadOnly)}
                goalActive={goal !== null}
                goalDescription={goal ? "View or update your goal" : "Set a goal for this session"}
                showPlan={showCodexPlanMode}
                onPlan={() => void toggleCodexPlanMode()}
                planDisabled={isReadOnly || planModeBusy}
                planActive={codexPlanMode}
                planLabel={codexPlanMode ? "Exit Plan mode" : "Enter Plan mode"}
                sideChatLabel="New subchat"
                sideChatDisabled={subchatBusy}
                onSideChat={
                  composerSessionId && !isReadOnly && supportsSideChat(sessionHarness)
                    ? () => startSubchat()
                    : undefined
                }
              />
              <ComposerMicButton
                key={nativeComposer.micKey}
                {...nativeComposer.micProps}
                className="size-8 md:size-7"
                enableHotkey={focused && visible}
                disabled={!canAttach || !focused || !visible}
                onVoiceStart={dictation.begin}
                onVoiceDiscard={dictation.discard}
                onTranscript={(text) => {
                  dictation.appendFinal(text);
                  dirtyRef.current = true;
                  // Dictation is a user-driven edit — exit prompt-recall mode
                  // so ArrowUp/ArrowDown don't clobber the dictated text.
                  resetCursor();
                  if (commandError !== null) setCommandError(null);
                }}
                onInterim={(text) => {
                  dictation.replaceInterim(text);
                  dirtyRef.current = true;
                  resetCursor();
                }}
              />
              {!subAgentLabel &&
                composerSessionId &&
                !(
                  composerSession?.hostId &&
                  composerWorkspace &&
                  isOwnerLevel(permissionLevel)
                ) && (
                  <HostBadge
                    sessionId={composerSessionId}
                    appearance="composer"
                    readOnly={isReadOnly}
                    onReconnect={onShowReconnectHelp}
                  />
                )}
              <div
                data-testid="composer-workspace-controls"
                className="flex min-w-0 items-center gap-1"
              >
                <ComposerWorkspaceStatus
                  workspaceControl={
                    composerSessionId &&
                    composerSession?.hostId &&
                    composerWorkspace &&
                    isOwnerLevel(permissionLevel) ? (
                      <WorkspaceSwitchControl
                        sessionId={composerSessionId}
                        hostId={composerSession.hostId}
                        workspace={composerWorkspace}
                        onReconnect={onShowReconnectHelp}
                        disabledReason={
                          composerSession.parentSessionId
                            ? "Change the parent chat's workspace"
                            : isWorking || hasPendingElicitation
                              ? "Wait for the current turn and approvals to finish"
                              : hasQueuedComposerMessages
                                ? "Send or remove queued messages before changing workspace"
                                : undefined
                        }
                      />
                    ) : undefined
                  }
                  workspacePath={composerWorkspace ?? null}
                  worktreePath={composerGit.worktreePath}
                  isWorktree={composerGit.isWorktree}
                  branch={composerGit.branch}
                  branchState={composerGit.branchState}
                  creationBranch={composerGit.creationBranch}
                  showWorktree={composerGit.isWorktree === true}
                />
              </div>
              {!approvalInPicker && approvalControl}
            </>
          ),
          trailing: (
            <>
              <div
                data-testid="composer-task-indicators"
                className="flex shrink-0 items-center gap-0 empty:hidden"
              ></div>
              <div className="flex min-w-0 items-center rounded-lg">
                <SessionHarnessPicker
                  approval={approvalInPicker ? approvalControl : null}
                  busy={configBusy}
                  busyRef={configBusyRef}
                  setBusy={setConfigBusy}
                  agentName={
                    subAgentName ??
                    agents?.find((agent) => agent.id === selectedAgentId)?.name ??
                    agents?.[0]?.name ??
                    null
                  }
                  harnessLabel={harnessLabel}
                  showModels={showModels}
                  showEffort={showEffort}
                  effortLevels={effortLevels}
                  modelPickerKind={modelPickerKind}
                  supportsModelReset={supportsModelReset}
                  codexModelOptions={codexModelOptions}
                  inferenceConfigured={inferenceConfigured}
                  inferenceError={inferenceError}
                  modelsFromLaunchPreview={modelsFromLaunchPreview}
                  modelLabelOptions={modelLabelOptions}
                  modelLabelHostId={composerSession?.hostId}
                  accountSession={composerSession}
                  permissionLevel={permissionLevel}
                  costRoutingEligible={costRoutingEligible}
                  modelPickWakesSession={nativeTerminalSession && runnerOnline === false}
                  // Config changes persist server-side and apply on the next
                  // wake/turn (the runner forward is best-effort), so the gear
                  // stays live wherever a message could be sent — including
                  // asleep/starting/unknown. Only read-only viewers and sessions
                  // no message can wake (unreachable) get an inert gear.
                  disabled={isReadOnly || unreachable}
                  openNonce={pickerOpenNonce}
                />
              </div>
              <ComposerContextRing
                contextWindow={composerContextWindow}
                tokensUsed={composerTokensUsed}
                className="size-8 justify-center md:size-7"
              />
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <ComposerSendButton
                      interrupt={showInterruptButton}
                      data-testid={
                        embedded
                          ? showInterruptButton
                            ? "side-chat-interrupt"
                            : "side-chat-send"
                          : undefined
                      }
                      disabled={
                        showInterruptButton
                          ? isReadOnly || interruptUnavailable
                          : !canSend || nativeComposer.dictating
                      }
                      title={showInterruptButton ? "Interrupt" : (sendDisabledReason ?? undefined)}
                      label={showInterruptButton ? "Interrupt" : "Send"}
                      aria-label={showInterruptButton ? "Interrupt" : "Send"}
                    />
                  </TooltipTrigger>
                  {!showInterruptButton && !preventsKeyboardSubmit && (
                    <KeyboardShortcutTooltipContent
                      label="Send"
                      keys={composerSendShortcutKeys(submitWithModEnter)}
                    />
                  )}
                </Tooltip>
              </TooltipProvider>
            </>
          ),
          testId: "composer-action-row",
        }}
      />
      {showGoalControl ? (
        <GoalDialog
          open={goalDialogOpen}
          onOpenChange={setGoalDialogOpen}
          conversationId={composerSessionId}
          readOnly={isReadOnly}
          goal={goal}
          onGoalChange={setGoalState}
        />
      ) : (
        (showClaudeGoalControl || showPollyCodexGoalControl) && (
          <CommandGoalDialog
            open={goalDialogOpen}
            onOpenChange={setGoalDialogOpen}
            readOnly={isReadOnly}
            onStartGoal={(condition) => onSend(`/goal ${condition}`)}
            backendLabel={showClaudeGoalControl ? "Claude" : "Codex"}
          />
        )
      )}
      <ComposerStatusLine />
    </form>
  );
}

export const Composer = memo(forwardRef(ComposerImpl));

/**
 * Whether the main chat's display-only "Working…" indicator should light up.
 *
 * @param sessionStatus - The main session status, e.g. ``"running"``.
 * @param options - Display gates for the main chat indicator.
 * @param options.hasPendingElicitation - ``true`` when an elicitation prompt
 *   owns the in-progress slot and should suppress the shimmer/pinned pill.
 * @param options.runnerOnline - Runner liveness: ``true`` online, ``false``
 *   known offline, ``undefined`` before the health poll resolves. A known-offline
 *   runner suppresses the indicator ONLY when the session is otherwise idle: a
 *   session actively reporting ``running``/``waiting`` cannot have an offline
 *   runner, so its live status wins over the ``/health`` poll — which polls at a
 *   10s cadence and reads stale-offline during the runner's connect window on a
 *   fresh session's first turn (it would otherwise hide "Working…" for seconds).
 * @param options.backgroundTaskCount - Background shells still running after
 *   the turn ended. A claude-native turn settles to ``idle`` (the status file's
 *   edge) even while shells run, so the bare status alone would hide the
 *   indicator; a positive count keeps it lit so "N background tasks still running"
 *   stays visible.
 * @param options.localSendInFlight - This client's own send is in flight
 *   (``chatStore.status === "streaming"``). Lights the indicator optimistically
 *   the moment the user presses Enter, before any server edge confirms the turn
 *   — the sidebar row already does this (see ``isStartingUp`` in Sidebar.tsx),
 *   so without it the two disagree for the dispatch round-trip. Distinct from
 *   ``sessionStatus``, which mirrors the server: this one means "we asked", not
 *   "the agent is working".
 * @returns ``true`` when the main session's own status should render Working.
 */
export function computeShowsWorking(
  sessionStatus: SessionStatus,
  options: {
    hasPendingElicitation: boolean;
    runnerOnline: boolean | undefined;
    backgroundTaskCount?: number;
    localSendInFlight?: boolean;
  },
): boolean {
  if (options.hasPendingElicitation) return false;
  const isWorking = computeIsWorking(sessionStatus);
  // A running/waiting session is proof the runner is up, so a stale
  // poll-derived ``runnerOnline === false`` must not suppress it. Only gate on
  // known-offline for the not-actively-working case (e.g. a background-shell
  // tally on an idle session). An in-flight local send is the same kind of
  // proof — the user just dispatched — so it also survives the gate.
  if (options.runnerOnline === false && !isWorking && !options.localSendInFlight) return false;
  return isWorking || options.localSendInFlight === true || (options.backgroundTaskCount ?? 0) > 0;
}

/**
 * Decide whether the carried initial prompt should be auto-sent now.
 *
 * The prompt is the optional first message the landing composer hands off via
 * the shared chatStore. It is sent exactly once per conversation, and only once
 * the session is ready: hydrated (snapshot loaded / stream bound) and an
 * agent resolved.
 *
 * We intentionally do NOT gate on runner liveness. The stream-bind gate
 * (``loadingConversation``) is load-bearing — the session stream is
 * live-tail with no replay buffer, so POSTing before ``bindStream``
 * connects would lose the turn's events ("no response"). But the runner
 * itself need not be online yet: the server's ``POST /events`` handler
 * holds the request open while a host-bound runner is spinning up (a 3s
 * connect grace, then a relaunch + 30s wait — see ``post_event`` in
 * ``sessions.py``), and only 503s if no runner ever comes online. So the
 * bubble (pushed synchronously by ``chatStore.send``) renders the moment
 * the stream binds, the server absorbs the runner race, and a genuinely
 * dead host surfaces as a failed send rather than a silently-dropped
 * prompt on an empty composer.
 *
 * @param params.initialPrompt Carried prompt text, or ``null``/``""``
 *   when none was passed, e.g. ``"read the README"``. Falsy text sends
 *   only when the prompt carries attachments (an image-only draft).
 * @param params.initialPromptFileCount Number of attachments on the
 *   carried prompt, e.g. ``1`` for an image-only draft, ``0`` when none.
 *   Files count as content: blank text with files still sends, matching
 *   the landing composer's submit gate.
 * @param params.promptConversationId The conversation id the prompt was
 *   consumed for, or ``null``. Must equal ``conversationId`` — a mismatch
 *   means the user switched sessions before the auto-send fired, so the
 *   prompt would leak into the now-active session.
 * @param params.sentForConversationId The conversation id the guard ref
 *   already auto-sent for, or ``null``. When it equals ``conversationId``
 *   the prompt was already dispatched for this session and must not
 *   resend; a different id (a later new chat reusing the mounted
 *   ChatPage) does not block.
 * @param params.conversationId Active session id from the URL, or
 *   ``null``/``undefined`` on the new-chat landing, e.g. ``"conv_abc"``.
 * @param params.loadingConversation ``true`` while the snapshot hydrates.
 * @param params.agentId Resolved agent id, or ``null`` before agents
 *   load, e.g. ``"ag_abc123"``.
 * @returns ``true`` only when every gate passes.
 */
export function shouldSendInitialPrompt(params: {
  initialPrompt: string | null;
  initialPromptFileCount: number;
  promptConversationId: string | null;
  sentForConversationId: string | null;
  conversationId: string | null | undefined;
  loadingConversation: boolean;
  agentId: string | null;
}): boolean {
  // Reject a contentless prompt — falsy text (null or "") AND no files —
  // so a manipulated router state can't fire send(""): defense-in-depth
  // alongside the dialog's blank guard. Blank text WITH attachments is an
  // image-only first message and passes; send() omits the input_text
  // block for blank text, so the wire shape stays valid.
  if (!params.initialPrompt && !params.initialPromptFileCount) return false;
  // The prompt must still belong to the active session. `initialPrompt` is
  // set by an effect whose `setInitialPrompt` doesn't flush until the next
  // render, so when the user switches `/c/:a` → `/c/:b` the auto-send effect
  // re-runs in the SWITCH commit with the STALE prompt (consumed for :a) but
  // the NEW conversationId (:b). send() then pins the live store id (already
  // :b) and the prompt leaks into the other session. Pinning the prompt to
  // the conversation it was consumed for closes that window.
  if (params.promptConversationId !== params.conversationId) return false;
  // Already dispatched for THIS conversation — don't resend. A different
  // (or null) id means a later new chat reusing the mounted ChatPage, so
  // it falls through and sends.
  if (params.sentForConversationId === params.conversationId) return false;
  if (!params.conversationId || params.loadingConversation || !params.agentId) {
    return false;
  }
  return true;
}

/**
 * Auto-send the landing composer's first message through the right wire
 * shape. A message the dialog matched to one of the agent's bundled
 * skills posts a ``slash_command`` event (the REPL's shape) so the
 * server resolves the skill — instead of the agent seeing literal
 * ``"/name"`` text. Everything else posts a plain message. The dialog
 * already kept ``skill`` null for native-terminal sessions (their CLI
 * owns slash commands) and for text that matched no bundled skill, so
 * both fall through to the plain path here. ``POST /events`` holds the
 * request while a host-bound runner boots, so the skill resolves
 * against the runner's real merged skill list once it registers.
 * Exported for unit testing.
 *
 * @param prompt The consumed pending prompt, e.g.
 *   ``{ text: "/review-pr 123", skill: { name: "review-pr", args: "123" } }``.
 * @param agentId Resolved agent id, e.g. ``"ag_abc123"``.
 * @param send ``chatStore.send`` — posts a plain user message with the
 *   prompt's landing attachments (an empty array when none). For an
 *   image-only draft the text is ``""`` and send() omits the
 *   ``input_text`` block, so the message is ``input_image`` blocks alone.
 * @param sendSlashCommand ``chatStore.sendSlashCommand`` — posts a
 *   ``slash_command`` event.
 */
export function dispatchInitialPrompt(
  prompt: PendingInitialPrompt,
  agentId: string,
  send: (text: string, agentId: string, files: File[], options?: SendOptions) => Promise<void>,
  sendSlashCommand: (
    name: string,
    args: string,
    agentId: string,
    options?: SendOptions,
  ) => Promise<void>,
  conversationId?: string,
): void {
  const options: SendOptions = {
    stableId: prompt.stableId,
    onAccepted: prompt.onAccepted,
    ...(conversationId ? { pinnedConversationId: conversationId } : {}),
  };
  if (prompt.skill) {
    if (prompt.stableId || prompt.onAccepted || conversationId) {
      void sendSlashCommand(prompt.skill.name, prompt.skill.args, agentId, {
        ...options,
      });
    } else {
      void sendSlashCommand(prompt.skill.name, prompt.skill.args, agentId);
    }
  } else {
    if (prompt.stableId || prompt.onAccepted || conversationId) {
      void send(prompt.text, agentId, prompt.files ?? [], {
        ...options,
      });
    } else {
      void send(prompt.text, agentId, prompt.files ?? []);
    }
  }
}

/**
 * Whether a session is an *unbound* coding fork — one that still needs the
 * directory picker to bind a host + workspace before it can run.
 *
 * The ``triune.fork.source_id`` label is *provenance*: it stays on the
 * clone forever, including after it is bound. So the label alone can't gate
 * the picker — a bound fork whose runner is merely offline would wrongly
 * open the picker, and the bind endpoint would 400 with "session already
 * has a runner bound". Gating additionally on an empty workspace mirrors the
 * server's ``needs_workspace`` connectivity flag (fork-source label present
 * AND ``workspace`` NULL): once the fork binds, ``workspace`` is set and this
 * returns false, routing an offline bound fork to the CLI reconnect dialog
 * like any other session.
 *
 * @param forkSourceId - The `triune.fork.source_id` label value, or null.
 * @param workspace - The session's bound workspace, or null/undefined when
 *   never bound.
 */
export function isUnboundCodingFork(params: {
  forkSourceId: string | null;
  workspace: string | null | undefined;
}): boolean {
  return params.forkSourceId !== null && !params.workspace;
}

// Import sources whose resume reconstructs conversation context from the
// triune-stored transcript, so it carries onto any chosen host. Kimi has no
// resume path (blank context regardless of host); kiro/qwen resume only from a
// local recording file that exists on the original machine, so a different host
// starts blank. The in-app resume picker is restricted to this portable set.
const HOST_PORTABLE_IMPORT_SOURCES = new Set(["claude", "codex", "pi", "opencode"]);

/**
 * Whether an unbound session may be resumed in-app via the "Resume on a machine"
 * picker. The picker calls `launch_runner`, which requires the caller to OWN the
 * session, and — for imported sessions — only reconstructs context for
 * host-portable harnesses. Non-owners (who would 404) and kimi/kiro/qwen imports
 * (which would launch with no context) are excluded so they route to the
 * terminal reconnect path instead of a picker that fails or starts blank.
 *
 * @param unbound - Session has no host and no runner.
 * @param isOwner - Caller holds owner level on the session.
 * @param importSource - `triune.import.source` label, or null for non-imports
 *   (e.g. an unbound fork, which is host-portable and owned by its creator).
 */
export function unboundSessionResumableInApp(params: {
  unbound: boolean;
  isOwner: boolean;
  importSource: string | null | undefined;
}): boolean {
  if (!params.unbound || !params.isOwner) return false;
  return params.importSource == null || HOST_PORTABLE_IMPORT_SOURCES.has(params.importSource);
}

const effortResetMessage = "The new model doesn’t support the previous effort. Using its default.";

function incompatibleEffort(
  options: readonly NativeModelOption[],
  model: string | null,
  effort: string | null,
): boolean {
  const row = model
    ? findNativeModelOption(options, model)
    : options.find((option) => option.isDefault);
  return (
    effort !== null &&
    row?.supportedReasoningEfforts != null &&
    !row.supportedReasoningEfforts.some(({ reasoningEffort }) => reasoningEffort === effort)
  );
}

function configChangeError(setting: string, error: unknown): string {
  const action = `Couldn’t change ${setting}.`;
  if (error instanceof ApiError && error.status === 403)
    return `${action} Ask the session owner to change it.`;
  if (error instanceof ApiError && error.code === "runner_unavailable")
    return `${action} Check that the session host is connected.`;
  if (setting === "harness")
    return error instanceof ApiError && error.status === 409
      ? `${action} ${error.message}`
      : `${action} Check the account and wait for the chat to be idle.`;
  if (setting === "speed" || setting === "Smart Routing")
    return `${action} Check the current model and account settings.`;
  if (setting === "reasoning effort")
    return `${action} Choose a supported level for the current model.`;
  return `${action} Check the current selection and choose a model available to this account.`;
}

type NativeModelPickerKind =
  "claude" | "codex" | "cursor" | "kiro" | "opencode" | "pi" | "devin" | "acp" | "configured";

type LabelSource =
  | {
      labels?: Record<string, string | null> | null;
      nativeChildCapabilities?: NativeChildCapabilities | null;
    }
  | null
  | undefined;

/**
 * Resolve a structural read-only reason from session labels.
 *
 * The live session snapshot is checked first because child sessions do
 * not appear in the sidebar list and because labels can change after
 * initial navigation (for example ``sys_session_close`` marks a child
 * ``triune.closed=true``). The sidebar row is only a fallback.
 *
 * @param activeSession - Live session snapshot, if loaded.
 * @param activeConv - Sidebar/session-list row fallback.
 * @returns Placeholder text for the composer when the session is
 *   structurally read-only, or ``null`` when normal permissions apply.
 */
export function readOnlyReasonForSessionLabels(
  activeSession: LabelSource,
  activeConv: LabelSource,
  nativeCapabilities?: NativeChildCapabilities | null,
): string | null {
  const closed = activeSession?.labels?.["triune.closed"] ?? activeConv?.labels?.["triune.closed"];
  if (closed === "true") {
    // A codex /side child is sealed (server-computed) once its ephemeral fork's
    // runner is gone; give it a side-chat-specific reason rather than the
    // generic sub-agent one so the user understands it's read-only for good.
    // "Side chat" is the nickname the server stamps on a /side fork.
    const wrapperLabel =
      activeSession?.labels?.["triune.wrapper"] ?? activeConv?.labels?.["triune.wrapper"];
    const nickname =
      activeSession?.labels?.["triune.codex_native.agent_nickname"] ??
      activeConv?.labels?.["triune.codex_native.agent_nickname"];
    if (wrapperLabel === "codex-native-ui-subagent" && nickname === "Side chat") {
      return "This side chat has ended and can't receive new messages";
    }
    return "This sub-agent session is closed";
  }
  const wrapper =
    activeSession?.labels?.["triune.wrapper"] ?? activeConv?.labels?.["triune.wrapper"];
  if (wrapper === "claude-code-native-ui-subagent" || wrapper === "codex-native-ui-subagent") {
    return nativeChildReadOnlyReason(nativeCapabilities ?? activeSession?.nativeChildCapabilities);
  }
  return null;
}

/**
 * A custom (label-less) session resolved to the native Codex harness.
 *
 * Custom YAML agents get no `triune.wrapper` presentation label, so the
 * resolved harness is the capability evidence. Any wrapper label — including
 * sub-agent variants like `codex-native-ui-subagent`, which cannot honor
 * mid-session overrides — keeps the label authoritative and skips the
 * fallback.
 */
/**
 * The wrapper label a session behaves as: its own, else the one its harness
 * implies.
 *
 * A session created before its harness was renamed carries no
 * ``triune.wrapper`` label — the ACP-era Devin rows are the live example — so
 * every label-driven surface below (model picker, effort ladder, permission mode)
 * would read it as non-native even though the runner resolves it to a native
 * harness and gives it a pane. Deriving from the harness fixes that for any
 * rename, and subsumes the codex-only special case this replaces.
 *
 * A sub-agent child is excluded: it owns no PTY and takes no input, so it must
 * not gain a picker just because its harness is native.
 */
function effectiveWrapperLabel(
  conv:
    | {
        labels?: Record<string, string | null> | null;
        harness?: string | null;
        parentSessionId?: string | null;
      }
    | null
    | undefined,
): string | undefined {
  const label = conv?.labels?.["triune.wrapper"];
  if (label != null) return label;
  if (conv?.parentSessionId != null) return undefined;
  return nativeCodingAgentForHarness(conv?.harness)?.wrapperLabel;
}

export function effortLevelsForConv(
  conv:
    | {
        labels?: Record<string, string | null> | null;
        harness?: string | null;
        parentSessionId?: string | null;
      }
    | null
    | undefined,
  codexModelOptions: readonly NativeModelOption[] = [],
  currentModel: string | null = null,
  effortFamily: string | null = null,
): readonly string[] {
  const wrapper = effectiveWrapperLabel(conv);
  const family =
    wrapper === "claude-code-native-ui"
      ? "anthropic"
      : wrapper === "pi-native-ui"
        ? "pi"
        : wrapper == null
          ? effortFamily
          : null;
  if (!currentModel && (wrapper === "codex-native-ui" || wrapper === "devin-native-ui")) return [];
  return modelEffortLevels(codexModelOptions, currentModel, effortLevelsForFamily(family));
}

/**
 * Which native model picker should be visible for *conv*?
 *
 * Gated on the wrapper label, not `triune.ui === "terminal"`:
 * other terminal-first wrappers may not be Claude/Codex-native (see
 * `TerminalFirstContext.tsx`).
 */
export function modelPickerKindForConv(
  conv:
    | {
        labels?: Record<string, string | null> | null;
        harness?: string | null;
        parentSessionId?: string | null;
        inferenceConfigured?: boolean;
      }
    | null
    | undefined,
  modelOptions: readonly NativeModelOption[] = [],
): NativeModelPickerKind | null {
  switch (effectiveWrapperLabel(conv)) {
    case "claude-code-native-ui":
      return "claude";
    case "codex-native-ui":
      return "codex";
    case "cursor-native-ui":
      return "cursor";
    case "kiro-native-ui":
      // Launch-only model selection: kiro applies ``--model`` at launch. Unlike
      // cursor/opencode there is no terminal->web model mirror, so the picker
      // reflects the pre-launch ``model_override`` selection.
      return "kiro";
    case "opencode-native-ui":
      // Like cursor: a vendor-owns-model wrapper that mirrors its live TUI
      // model into the session ``model_override`` (the forwarder's terminal→web
      // mirror), so the picker surfaces that as the live model.
      return "opencode";
    case "devin-native-ui":
      // Like opencode/pi: Devin mirrors its live model into ``model_override``
      // (the executor types ``/model`` when a routed model changes).
      return "devin";
    case "pi-native-ui":
      // Like cursor: the runner types a model switch into the live Pi process
      // (via the bridge inbox → Pi's ``setModel``) and Pi mirrors its own
      // ``/model`` picks back to ``model_override`` via the extension's
      // model_select handler, so the picker surfaces that as the live model.
      return "pi";
    default:
      if (conv?.inferenceConfigured) return "configured";
      // Generic ACP sessions carry no wrapper label; the server canonicalizes
      // ``acp:<slug>`` ids to "acp" in the snapshot's harness field.
      if (conv?.harness === "acp" && modelOptions.length > 1) return "acp";
      return null;
  }
}

export function shouldShowModelPicker(
  conv:
    | {
        labels?: Record<string, string | null> | null;
        harness?: string | null;
        inferenceConfigured?: boolean;
      }
    | null
    | undefined,
  modelOptions: readonly NativeModelOption[] = [],
): boolean {
  return modelPickerKindForConv(conv, modelOptions) !== null;
}

/**
 * True when effort controls should be visible.
 *
 * :param conv: Session or sidebar row carrying labels. ``null`` or missing
 *     labels fail closed.
 * :returns: True only when the session supports Web UI effort controls.
 */
export function shouldShowEffortPicker(
  conv:
    | {
        labels?: Record<string, string | null> | null;
        harness?: string | null;
        parentSessionId?: string | null;
      }
    | null
    | undefined,
  effortFamily: string | null = null,
): boolean {
  return supportsEffortControl(conv, effortFamily);
}

export function shouldShowCodexPlanModeControl(
  conv: { labels?: Record<string, string | null> | null } | null | undefined,
): boolean {
  return isCodexNativeSession(conv);
}

/**
 * True when the claude-native permission-mode picker should be visible.
 *
 * Claude-native sessions only: the switch drives Claude Code's own
 * shift+tab cycle, which no other harness has.
 *
 * :param conv: Session-like object carrying `labels`; a missing session
 *     or missing labels fails closed.
 * :returns: True only for sessions running the claude-native wrapper.
 */
export function shouldShowPermissionModeControl(
  conv: { labels?: Record<string, string | null> | null } | null | undefined,
): boolean {
  // Devin cycles its own rungs with Shift+Tab, which the runner drives, so it
  // gets the same control — with its own vocabulary (see `permissionOptions`).
  return isClaudeNativeSession(conv) || modelPickerKindForConv(conv) === "devin";
}

/**
 * True when the codex-native approval-mode picker should be visible.
 *
 * Codex-native sessions only: the switch drives Codex's own approval/sandbox
 * presets (the ``/permissions`` popup), which no other harness has.
 *
 * :param conv: Session-like object carrying `labels`; a missing session or
 *     missing labels fails closed.
 * :returns: True only for sessions running the codex-native wrapper.
 */
export function shouldShowCodexApprovalModeControl(
  conv: { labels?: Record<string, string | null> | null } | null | undefined,
): boolean {
  return isCodexNativeSession(conv);
}

/**
 * True when the session Goal control should be visible.
 *
 * @param conv - Session or sidebar row carrying labels. ``null`` or missing
 *   labels fail closed.
 * @returns True only for Codex-native wrapper sessions until the server
 *   advertises a generic goal capability.
 */
export function shouldShowGoalControl(
  conv: { labels?: Record<string, string | null> | null } | null | undefined,
): boolean {
  return isCodexNativeSession(conv);
}

/** True for top-level Polly sessions running on the Claude SDK harness. */
export function shouldShowPollyClaudeGoalControl(
  session: Pick<Session, "agentName" | "harness" | "parentSessionId"> | null | undefined,
): boolean {
  return (
    session?.parentSessionId == null &&
    session?.agentName?.toLowerCase() === "polly" &&
    session?.harness === "claude-sdk"
  );
}

/** True for top-level Polly sessions running on the Codex harness. */
export function shouldShowPollyCodexGoalControl(
  session: Pick<Session, "agentName" | "harness" | "parentSessionId"> | null | undefined,
): boolean {
  return (
    session?.parentSessionId == null &&
    session?.agentName?.toLowerCase() === "polly" &&
    session?.harness === "codex"
  );
}

/**
 * Whether the session surfaces any run-config the gear modal can edit. Shared
 * render guard for the config gear and click-to-open gate for the model/effort
 * label half of the composer's split pill, so both halves stay in lockstep.
 */
function hasSessionConfig({
  showModels,
  showEffort,
}: {
  showModels: boolean;
  showEffort: boolean;
}): boolean {
  return showModels || showEffort;
}

function forkTarget(session: Session, target: ComposerTarget) {
  const { harness, group, accountId, label } = target;
  return {
    sourceSessionId: session.id,
    targetAgentId: target.agent.id,
    targetAccount:
      group === "accounts" && session.hostId && supportsHarnessAccounts(harness)
        ? { hostId: session.hostId, harness, accountId: accountId ?? null, label }
        : undefined,
  };
}

/** Accounts and agents for an open chat. Rows that cannot switch in place offer a fork. */
function SessionTargetSections({
  session,
  sessionAccount: account,
  routingOn,
  disabled,
  select,
  ...config
}: Omit<ComponentProps<typeof ComposerConfigSections>, "account"> & {
  session: Session;
  sessionAccount: ReturnType<typeof useSessionHarnessAccount>;
  routingOn: boolean;
  disabled: boolean;
  select: (target: ComposerTarget) => void;
}) {
  const fork = useForkDialog();
  const catalog = useAvailableAgents({ pinnedAgentIds: [session.agentId] });
  const agents = selectableSessionAgents(catalog.data ?? []);
  // A session-scoped agent may no longer be discoverable in the first page of Mine.
  if (!agents.some((agent) => agent.id === session.agentId)) {
    const name = session.agentName ?? "Current agent";
    agents.unshift({
      id: session.agentId,
      name,
      display_name: name,
      harness: session.harness ?? null,
      description: null,
      skills: [],
    });
  }
  const { targets } = useComposerTargets({
    agents,
    host: account.host,
    profiles: account.showAccount,
    identitiesEnabled: account.showAccount,
  });
  const source = agents.find((agent) => agent.id === session.agentId)!;
  const native = nativeCodingAgentForHarness(session.harness);
  // The server converts history in place only between the built-in Claude and Codex harnesses.
  const builtin =
    account.showAccount &&
    isHarnessTarget(source) &&
    source.name === native?.agentName &&
    session.labels?.["triune.wrapper"] === native.wrapperLabel;
  const action = ({ agent, harness, group }: ComposerTarget) => {
    if (group === "agents") return "fork";
    if (account.showAccount && harness === session.harness) return "account";
    return builtin &&
      supportsHarnessAccounts(harness) &&
      agent.name === nativeCodingAgentForHarness(harness)?.agentName
      ? "agent"
      : "fork";
  };
  const section = composerTargetSection({
    prefix: "chat",
    targets,
    selectedAgentId: session.agentId,
    selectedAccountAgentId: account.showAccount
      ? targets.find(({ group, harness }) => group === "accounts" && harness === session.harness)
          ?.agent.id
      : session.agentId,
    selectedAccountId: account.showAccount ? account.confirmedAccount : null,
    state: (target) => {
      const kind = action(target);
      if (kind === "account") return { disabled: disabled || !account.canSwitchAccount };
      if (kind === "agent")
        return {
          disabled: disabled || routingOn || !account.canSwitchAgent,
          note: routingOn ? "Turn off Smart Routing to switch" : undefined,
        };
      const available =
        fork?.canFork && !fork.disabledReason && forkTargetCarriesHistory(target.harness);
      return {
        disabled: disabled || !available,
        note: available ? "Fork…" : (fork?.disabledReason ?? "Can’t continue this chat"),
      };
    },
    onSelect: (target) => {
      if (action(target) === "fork") fork?.openForkDialog(forkTarget(session, target));
      else select(target);
    },
  });
  if (account.showAccount) {
    section.leading = <SessionAccountFeedback account={account} />;
    section.manageAccounts = { hostId: session.hostId, harness: session.harness };
  }
  if (
    account.confirmedAccount != null &&
    !account.namedAccounts.some(({ id }) => id === account.confirmedAccount)
  ) {
    section.choices.unshift({
      key: "missing",
      checked: true,
      disabled: true,
      label: account.inventoryPending ? "Loading account…" : "Unavailable account",
      testId: `chat-account-${account.confirmedAccount}`,
    });
  }
  return <ComposerConfigSections {...config} account={section} />;
}

export function SessionHarnessPicker({
  approval,
  busy,
  busyRef,
  setBusy,
  agentName,
  harnessLabel,
  showModels,
  showEffort,
  effortLevels,
  modelPickerKind,
  supportsModelReset,
  codexModelOptions,
  inferenceConfigured,
  inferenceError,
  modelsFromLaunchPreview,
  modelLabelOptions,
  modelLabelHostId,
  accountSession,
  permissionLevel,
  costRoutingEligible,
  modelPickWakesSession,
  disabled,
  openNonce = 0,
}: {
  busy: boolean;
  approval: React.ReactNode;
  busyRef: { current: boolean };
  setBusy: (busy: boolean) => void;
  agentName: string | null;
  harnessLabel: string | null;
  showModels: boolean;
  showEffort: boolean;
  effortLevels: readonly string[];
  modelPickerKind: NativeModelPickerKind | null;
  supportsModelReset: boolean;
  codexModelOptions: readonly NativeModelOption[];
  inferenceConfigured?: boolean;
  inferenceError?: string | null;
  modelsFromLaunchPreview?: boolean;
  modelLabelOptions: readonly NativeModelOption[];
  modelLabelHostId: string | null | undefined;
  accountSession: Session | null;
  permissionLevel: number | null;
  costRoutingEligible: boolean;
  /** A model pick must first wake this native session's runner, which can take a while. */
  modelPickWakesSession: boolean;
  disabled: boolean;
  openNonce?: number;
}) {
  const useChatStore = useConversationChatStore();
  const focused = useConversationChatFocused();
  const visible = useConversationChatVisible();
  const isMobile = useIsMobileViewport();
  const [menuOpen, setMenuOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [nativeOpen, setNativeOpen] = useState(false);
  const account = useSessionHarnessAccount({
    conversationId: accountSession?.id ?? null,
    harness: accountSession?.harness ?? accountSession?.labels?.["triune.wrapper"],
    hostId:
      accountSession?.archived || accountSession?.parentSessionId ? null : accountSession?.hostId,
    permissionLevel: accountSession?.permissionLevel ?? permissionLevel,
    requested: visible && (nativeOpen || (menuOpen && (!isMobile || configOpen))) && !disabled,
  });
  const [startingSession, setStartingSession] = useState(false);
  const [consent, setConsent] = useState<{ target: ComposerTarget; reason: string } | null>(null);
  const fork = useForkDialog();
  const [cycleDraft, setCycleDraft] = useState<{
    sessionId: string | null;
    model?: { key: string; id: string | null };
    effort?: string;
  } | null>(null);
  const cycleDraftRef = useRef(cycleDraft);
  const cancelCycle = useCallback(() => {
    cycleDraftRef.current = null;
    setCycleDraft(null);
  }, []);
  useEffect(
    () => () => {
      cycleDraftRef.current = null;
    },
    [],
  );
  const appliedOpenNonce = useRef(0);
  const conversationId = useChatStore((state) => state.conversationId);
  const sessionHarness = useChatStore((state) => state.sessionHarness);
  const subAgentName = useChatStore((state) => state.subAgentName);
  const pendingModelChange = useChatStore((state) => state.pendingModelChange);
  const sessionModelSeeded = useChatStore((state) => state.sessionModelSeeded);
  const selectedEffort = useSessionEffort();
  const costControlModeOverride = useChatStore((state) => state.costControlModeOverride);
  const routingOn = costRoutingEligible && costControlModeOverride === "on";
  const {
    effectiveModel,
    modelLabel,
    modelLabelLoading,
    modelLabelUnavailable,
    modelOptions,
    pickerSelectedModel,
  } = useResolvedComposerModel(
    modelPickerKind,
    codexModelOptions,
    modelLabelOptions,
    modelLabelHostId,
  );
  const modelSummary = modelLabelLoading
    ? "Loading model…"
    : modelLabelUnavailable
      ? (effectiveModel ?? pickerSelectedModel ?? "Model name unavailable")
      : modelLabel;
  const nativeAgent =
    nativeCodingAgentForHarness(sessionHarness) ??
    (modelPickerKind ? nativeCodingAgentForHarness(modelPickerKind + "-native") : undefined);
  const iconAgent = {
    name: nativeAgent?.agentName ?? agentName ?? subAgentName ?? "",
    harness: nativeAgent?.harness ?? sessionHarness,
  };
  const summary = useSessionConfigSummary({
    harnessLabel,
    showModels,
    showEffort,
    codexModelOptions,
    effectiveModel,
    modelLabel: modelSummary,
    costRoutingEligible,
  });
  const targetSession =
    account.canManageAccount &&
    accountSession?.id === conversationId &&
    accountSession?.hostId &&
    !accountSession.parentSessionId &&
    !accountSession.archived
      ? accountSession
      : null;
  const configurable = !!targetSession || hasSessionConfig({ showModels, showEffort });
  const effortLabel =
    (showEffort || showModels) && !routingOn ? formatStatusEffortLabel(selectedEffort) : null;
  const label = routingOn
    ? SMART_ROUTING_LABEL
    : modelLabelLoading
      ? ""
      : compactModelTriggerLabel(
          modelSummary ?? nativeAgent?.displayName ?? harnessLabel ?? "Session",
        );
  const levelsForModel = (model: string | null) =>
    modelEffortLevels(codexModelOptions, model, showEffort ? effortLevels : []);
  const availableEfforts = levelsForModel(pickerSelectedModel);
  useEffect(() => {
    cancelCycle();
    setNativeOpen(false);
    setMenuOpen(false);
    setConfigOpen(false);
    setModelSearch("");
    setConsent(null);
  }, [conversationId, cancelCycle]);
  const apply = async (change: () => Promise<unknown>, wakesSession = false, setting = "speed") => {
    if (disabled || busyRef.current || pendingModelChange !== null) return;
    busyRef.current = true;
    setBusy(true);
    setStartingSession(wakesSession);
    try {
      await change();
    } catch (error) {
      if (useChatStore.getState().conversationId === conversationId)
        toast.error(configChangeError(setting, error));
    } finally {
      busyRef.current = false;
      setBusy(false);
      setStartingSession(false);
    }
  };
  const switchHarness = async (target: ComposerTarget, allowBroader = false) => {
    if (!targetSession) return;
    const { id } = targetSession;
    const { harness } = target;
    const previous = readChatChoices(targetSession, useChatStore.getState());
    try {
      await account.switchAgent(target.agent.id, target.accountId ?? null, allowBroader);
    } catch (error) {
      if (useChatStore.getState().conversationId !== id) return;
      if (allowBroader || !isPermissionConfirmationRequired(error)) {
        if (!fork?.canFork || fork.disabledReason || !forkTargetCarriesHistory(harness))
          throw error;
        toast.error(configChangeError("harness", error), {
          duration: 12_000,
          action: {
            label: "Fork…",
            onClick: () => fork.openForkDialog(forkTarget(targetSession, target)),
          },
        });
        return;
      }
      setMenuOpen(false);
      setConfigOpen(false);
      setConsent({ target, reason: broaderCodexReason(previous.permission) });
      return;
    }
    const lost = await restoreChatChoices(id, harness, previous, useChatStore.getState);
    if (!lost.length || useChatStore.getState().conversationId !== id) return;
    const name = nativeCodingAgentForHarness(harness)?.displayName ?? target.label;
    toast.info(`Switched to ${name}`, {
      description: `Not carried over: ${lost.join(", ")}. ${name} uses its own defaults for these.`,
      duration: 12_000,
    });
  };
  const changeModel = async (modelId: string | null, nextEffort?: string) => {
    const store = useChatStore.getState();
    const sourceSessionId = store.conversationId;
    const clearEffort =
      nextEffort === undefined &&
      ((selectedEffort !== null && composerFusion !== undefined && isFusionModelUid(modelId)) ||
        incompatibleEffort(codexModelOptions, modelId, selectedEffort));
    // Codex validates inherited effort when switching models. Send both
    // fields together, including an explicit reset for an incompatible level.
    const combinedEffort = clearEffort ? null : nextEffort;
    await store.setModel(modelId, {
      expectConfirmation:
        (modelPickerKind === "claude" || modelPickerKind === "codex") && !modelsFromLaunchPreview,
      ...(modelPickerKind === "codex" &&
        combinedEffort !== undefined && { reasoningEffort: combinedEffort }),
    });
    if (useChatStore.getState().conversationId !== sourceSessionId) return;
    if (clearEffort) {
      if (modelPickerKind !== "codex") await store.setEffort(null);
      toast.info(effortResetMessage);
    }
    if (
      costRoutingEligible &&
      routingOn &&
      useChatStore.getState().conversationId === sourceSessionId
    )
      await store.setCostControlMode("off");
  };
  const selectModel = (modelId: string | null) => {
    cancelCycle();
    void apply(() => changeModel(modelId), modelPickWakesSession, "the model");
  };
  const selectEffort = (effort: string) => {
    cancelCycle();
    void apply(() => useChatStore.getState().setEffort(effort), false, "reasoning effort");
  };
  // Devin Fusion: the composed `fusion-…` id is the model; the lead effort is
  // baked in, so it carries no separate reasoning effort.
  const composerFusionOption = fusionOption(modelOptions);
  const composerFusion = composerFusionOption?.fusion;
  const fusionSelected = composerFusion !== undefined && isFusionModelUid(pickerSelectedModel);
  const resetRow = supportsModelReset
    ? modelOptions.find((row) => row.isDefault && !/^(default|off|reset)$/i.test(row.id))
    : undefined;
  const modelValueForKey = (key: string): string | null => {
    if (composerFusion !== undefined && key === composerFusionOption?.id)
      return composerFusion.default;
    return key && key !== resetRow?.id ? key : null;
  };
  const modelSection: ComposerConfigSection | undefined = showModels
    ? {
        testId: "composer-agent-models",
        header: "Models",
        leading:
          (inferenceConfigured && inferenceError) || modelOptions.length === 0 ? (
            <div className="px-2 py-1 text-xs text-muted-foreground" role="status">
              {inferenceError
                ? "Couldn’t load session models. Check this harness’s configuration in Settings."
                : "No usable models are available for this session."}
            </div>
          ) : undefined,
        choices: [
          ...(supportsModelReset && !inferenceConfigured && !resetRow
            ? [
                {
                  key: "",
                  label: "Default",
                  checked: !routingOn && pickerSelectedModel === null,
                  disabled: busy || pendingModelChange !== null || !!inferenceError,
                  onSelect: () => selectModel(null),
                  testId: "composer-agent-model-default",
                },
              ]
            : []),
          ...modelOptions.map((model) => ({
            key: model.id,
            label: nativeModelLabel(model),
            checked:
              !routingOn &&
              (composerFusion !== undefined && model.id === composerFusionOption?.id
                ? isFusionModelUid(pickerSelectedModel)
                : model.id === pickerSelectedModel),
            disabled: busy || pendingModelChange !== null || !!inferenceError,
            onSelect: () => selectModel(modelValueForKey(model.id)),
            testId: `composer-agent-model-${model.id === "default" ? "literal-default" : model.id}`,
            title: nativeModelTooltip(model),
            className: "whitespace-normal break-words",
            data: { "data-model-id": model.id },
          })),
          ...(pickerSelectedModel &&
          !fusionSelected &&
          !modelOptions.some((model) => model.id === pickerSelectedModel)
            ? [
                {
                  key: pickerSelectedModel,
                  label: `${modelLabel ?? pickerSelectedModel} (current)`,
                  checked: !routingOn,
                  disabled: true,
                  className: "whitespace-normal break-words",
                  data: { "data-model-id": pickerSelectedModel },
                },
              ]
            : []),
        ],
      }
    : undefined;
  const buildEffortSection = (
    levels: readonly string[],
    current: string | null,
    routed: boolean,
    onSelect: (effort: string) => void,
  ): ComposerConfigSection => ({
    testId: "composer-agent-efforts",
    header: modelPickerKind === "pi" ? "Thinking level" : "Effort",
    choices: levels.map((effort) => ({
      key: `effort:${effort}`,
      label: formatStatusEffortLabel(effort) ?? effort,
      checked: !routed && effort === current,
      disabled: routed || busy || pendingModelChange !== null || !!inferenceError,
      onSelect: () => onSelect(effort),
      testId: `composer-agent-effort-${effort}`,
      data: { "data-effort-level": effort },
    })),
  });
  const missingEffort =
    showModels &&
    !routingOn &&
    !fusionSelected &&
    selectedEffort &&
    !availableEfforts.includes(selectedEffort);
  const effortSection =
    (showEffort && availableEfforts.length > 0) || missingEffort
      ? buildEffortSection(availableEfforts, selectedEffort, routingOn, selectEffort)
      : undefined;
  if (effortSection && missingEffort && selectedEffort) {
    effortSection.choices.push({
      key: `effort:${selectedEffort}`,
      label: `${selectedEffort} (current)`,
      checked: true,
      disabled: true,
    });
  }
  const fusionSections: readonly ComposerConfigSection[] | undefined =
    composerFusion !== undefined && fusionSelected && !routingOn
      ? buildFusionSections({
          descriptor: composerFusion,
          modelUid: pickerSelectedModel ?? composerFusion.default,
          testIdPrefix: "composer-agent",
          onChange: selectModel,
          disabled: busy || pendingModelChange !== null,
        })
      : undefined;
  const staged = cycleDraft?.sessionId === conversationId ? cycleDraft : null;
  const appliedModelKey = modelSection?.choices.find((choice) => choice.checked)?.key;
  const appliedModelId =
    composerFusion !== undefined && pickerSelectedModel === "fusion"
      ? composerFusion.default
      : pickerSelectedModel;
  const cycleModel = staged?.model ? staged.model.id : pickerSelectedModel;
  const cycleRoutingOn = routingOn && staged?.model === undefined;
  const cycleEffortLevels = levelsForModel(cycleModel);
  const modelIdForKey = (key: string) =>
    key === appliedModelKey ? appliedModelId : modelValueForKey(key);
  const stageModel = (key: string, id = modelIdForKey(key)) => {
    const previous = cycleDraftRef.current;
    const levels = levelsForModel(id);
    const effort = previous?.sessionId === conversationId ? previous.effort : undefined;
    const next = {
      sessionId: conversationId,
      model: { key, id },
      effort: effort !== undefined && levels.includes(effort) ? effort : undefined,
    };
    cycleDraftRef.current = next;
    setCycleDraft(next);
  };
  const stageEffort = (effort: string) => {
    const previous = cycleDraftRef.current;
    const next = {
      ...(previous?.sessionId === conversationId ? previous : {}),
      sessionId: conversationId,
      effort,
    };
    cycleDraftRef.current = next;
    setCycleDraft(next);
  };
  const cycleModelSection = modelSection && {
    ...modelSection,
    choices: modelSection.choices.map((choice) => ({
      ...choice,
      checked: staged?.model ? choice.key === staged.model.key : choice.checked,
      onSelect: choice.onSelect ? () => stageModel(choice.key) : undefined,
    })),
  };
  const cycleEffortSection: ComposerConfigSection | undefined =
    composerFusion !== undefined && isFusionModelUid(cycleModel) && !cycleRoutingOn
      ? buildFusionSections({
          descriptor: composerFusion,
          modelUid: cycleModel ?? composerFusion.default,
          testIdPrefix: "composer-agent",
          onChange: (modelUid) => stageModel(composerFusionOption!.id, modelUid),
          disabled: busy || pendingModelChange !== null,
        })[1]
      : cycleEffortLevels.length > 0
        ? buildEffortSection(
            cycleEffortLevels,
            staged?.effort ?? selectedEffort,
            cycleRoutingOn,
            stageEffort,
          )
        : undefined;
  const applySelection = (draft: typeof cycleDraft) => {
    if (!draft || disabled || draft.sessionId !== useChatStore.getState().conversationId) {
      dismissPreview();
      return false;
    }
    if (busyRef.current || useChatStore.getState().pendingModelChange !== null) return false;
    const modelChanged =
      draft.model !== undefined &&
      (draft.model.key !== appliedModelKey || draft.model.id !== appliedModelId);
    const effort = draft.effort;
    const levels = levelsForModel(draft.model ? draft.model.id : pickerSelectedModel);
    const effortChanged = effort !== undefined && effort !== selectedEffort;
    const modelChoice = modelSection?.choices.find((choice) => choice.key === draft.model?.key);
    if (effort !== undefined && !levels.includes(effort)) {
      dismissPreview();
      toast.error("That effort is no longer available. Choose a level for the current model.");
      return false;
    }
    if (
      (modelChanged && (!modelChoice?.onSelect || modelChoice.disabled)) ||
      (effortChanged && routingOn && !draft.model)
    ) {
      dismissPreview();
      return false;
    }
    if (!modelChanged && !effortChanged) {
      dismissPreview();
      return true;
    }
    cancelCycle();
    void apply(
      async () => {
        if (modelChanged) await changeModel(draft.model!.id, effort);
        if (draft.sessionId !== useChatStore.getState().conversationId) return;
        if (effortChanged && !(modelChanged && modelPickerKind === "codex")) {
          try {
            await useChatStore.getState().setEffort(effort);
          } catch (error) {
            if (draft.sessionId === useChatStore.getState().conversationId)
              toast.error(configChangeError("reasoning effort", error));
          }
        }
      },
      modelChanged && modelPickWakesSession,
      modelChanged ? "the model" : "reasoning effort",
    );
    return true;
  };
  const { preview, dismissPreview } = useComposerConfigCycleHotkeys(
    cycleModelSection?.choices,
    cycleEffortSection?.choices.filter(({ key }) => key !== "__fast__"),
    focused && !disabled && !busy && !nativeOpen && pendingModelChange === null,
    busy || pendingModelChange !== null,
    staged
      ? { apply: () => applySelection(cycleDraftRef.current), cancel: cancelCycle }
      : undefined,
  );
  useEffect(() => dismissPreview(), [conversationId, disabled, dismissPreview]);
  const accountProfiles = [
    { id: null, name: account.machineName, signed_in: null },
    ...account.namedAccounts,
  ];
  const unavailableAccount =
    account.confirmedAccount != null &&
    !account.namedAccounts.some(({ id }) => id === account.confirmedAccount)
      ? account.confirmedAccount
      : null;
  const routingControl = costRoutingEligible && showModels && (
    <DropdownMenuItem
      disabled={busy || pendingModelChange !== null}
      onSelect={() => {
        cancelCycle();
        void apply(
          () => useChatStore.getState().setCostControlMode(routingOn ? "off" : "on"),
          false,
          "Smart Routing",
        );
      }}
      data-active={routingOn ? "true" : undefined}
      className="items-center text-13 data-[active=true]:bg-muted data-[active=true]:text-foreground dark:data-[active=true]:bg-muted/50"
    >
      <WandSparklesIcon className="size-4" />
      {SMART_ROUTING_LABEL}
    </DropdownMenuItem>
  );
  const accountName = accountProfiles.find(({ id }) => id === account.confirmedAccount)?.name;
  const openWebConfig = useCallback(() => {
    cancelCycle();
    setMenuOpen(true);
    setConfigOpen(isMobile);
  }, [cancelCycle, isMobile]);
  const webOpen = menuOpen || !!consent || !!preview;
  const needsAccountReview = !!account.error || (!!unavailableAccount && !account.inventoryPending);
  const sessionEditable =
    focused &&
    visible &&
    !disabled &&
    !busy &&
    !accountSession?.archived &&
    accountSession?.id === conversationId &&
    (accountSession.permissionLevel ?? permissionLevel) !== 1 &&
    !isUnboundCodingFork({
      forkSourceId: accountSession.labels?.["triune.fork.source_id"] ?? null,
      workspace: accountSession.workspace,
    });
  useEffect(() => {
    // Account lookup failures and retry actions live in the full picker.
    if (nativeOpen && sessionEditable && needsAccountReview) openWebConfig();
  }, [nativeOpen, sessionEditable, needsAccountReview, openWebConfig]);
  const openNativeModel = useNativeModelPicker({
    sessionId:
      sessionEditable &&
      !routingOn &&
      !webOpen &&
      !inferenceError &&
      !composerFusion &&
      !account.pending &&
      !needsAccountReview
        ? conversationId
        : null,
    hostId: accountSession?.hostId,
    agentId: accountSession?.agentId,
    webOpen: visible && focused && webOpen,
    open: nativeOpen,
    setOpen: setNativeOpen,
    configure: openWebConfig,
    accountOrAgent:
      (account.showAccount ? accountName : null) ??
      accountSession?.agentName ??
      agentName ??
      nativeAgent?.displayName ??
      "",
    harness: nativeAgent?.displayName ?? harnessLabel ?? "",
    loading: account.showAccount && (account.loading || account.inventoryPending),
    models: modelSection?.choices,
    effort: selectedEffort,
    levels: (key) => levelsForModel(modelIdForKey(key)),
    confirm: (key, effort) =>
      applySelection({ sessionId: conversationId, model: { key, id: modelIdForKey(key) }, effort }),
  });
  useEffect(() => {
    if (!openNonce || openNonce === appliedOpenNonce.current) return;
    appliedOpenNonce.current = openNonce;
    if (!disabled && configurable && !nativeOpen && !openNativeModel()) openWebConfig();
  }, [openNonce, disabled, configurable, nativeOpen, openNativeModel, openWebConfig]);
  const terms = modelSearch.trim().toLowerCase().split(/\s+/);
  const filteredModels = modelSection?.choices.filter((choice) =>
    terms.every((term) => `${choice.key} ${choice.label}`.toLowerCase().includes(term)),
  );
  const speedChoice = useSessionSpeed({
    model:
      sessionHarness === "codex-native" &&
      showModels &&
      !modelsFromLaunchPreview &&
      !routingOn &&
      !account.pending &&
      !(account.showAccount && (account.loading || account.error || unavailableAccount))
        ? codexModelOptions.find(({ id }) => id === pickerSelectedModel)
        : null,
    disabled: disabled || busy || pendingModelChange !== null,
    apply,
  });
  const config: ComponentProps<typeof ComposerConfigSections> = {
    columns: true,
    testId: isMobile ? undefined : "composer-agent-config-menu",
    speed: speedChoice,
    approval,
    models: modelSection &&
      filteredModels && {
        ...modelSection,
        leading: (
          <>
            <Input
              aria-label="Search models"
              placeholder="Search models…"
              value={modelSearch}
              onChange={(event) => setModelSearch(event.target.value)}
              data-testid="composer-agent-model-search"
            />
            {routingControl}
            {modelSection.leading}
            {!modelSection.leading && !filteredModels.length && (
              <div role="status" className="px-2 py-1 text-xs text-muted-foreground">
                No matching models
              </div>
            )}
          </>
        ),
        choices: filteredModels,
      },
    efforts: effortSection,
    extra: fusionSections,
  };
  const configContent = (
    <>
      {startingSession && (
        <div
          className="px-2 py-1 text-xs whitespace-normal text-muted-foreground"
          data-testid="composer-agent-starting-session"
        >
          <OperationStatus className="text-xs">
            Starting the session to switch models…
          </OperationStatus>
        </div>
      )}
      {targetSession && menuOpen ? (
        <SessionTargetSections
          {...config}
          session={targetSession}
          sessionAccount={account}
          routingOn={routingOn}
          disabled={busy || pendingModelChange !== null}
          select={(target) => {
            cancelCycle();
            setModelSearch("");
            if (target.harness === targetSession.harness) account.select(target.accountId ?? null);
            else void apply(() => switchHarness(target), false, "harness");
          }}
        />
      ) : (
        <ComposerConfigSections {...config} />
      )}
    </>
  );
  const picker = (
    <HarnessPicker
      columns={!isMobile || configOpen}
      cyclePreview={
        preview === "models"
          ? cycleModelSection
          : preview === "efforts"
            ? cycleEffortSection
            : undefined
      }
      cyclePreviewHint={
        staged ? "Applies after 2 seconds · Enter to apply · Esc to cancel" : undefined
      }
      onDismissCyclePreview={dismissPreview}
      open={menuOpen}
      onOpenChange={(next) => {
        if (next && openNativeModel()) return;
        if (!next || (!disabled && !busy && configurable)) setMenuOpen(next);
        if (!next) {
          setConfigOpen(false);
          setModelSearch("");
        }
      }}
      trigger={{
        label: "Configure session",
        menuFeedback: "composer",
        model: accountName && label ? `${label} · ${accountName}` : label,
        effort: effortLabel ?? undefined,
        icon: <ComposerAgentIcon agent={iconAgent} />,
        disabled: busy || !configurable,
        "aria-disabled": disabled || busy || !configurable,
        className: disabled ? "cursor-default opacity-50" : undefined,
        testIdPrefix: "composer",
        "data-testid": "composer-config-gear",
        loading: modelLabelLoading && !routingOn,
        pending:
          account.pending ||
          ((sessionModelSeeded || pendingModelChange !== null) &&
            (modelPickerKind === "claude" || modelPickerKind === "codex")),
      }}
      tooltip={<ComposerConfigTooltipRows rows={summary} />}
      tooltipTestId="composer-config-gear-tooltip"
      testId="composer-agent-menu"
    >
      {!isMobile ? (
        configContent
      ) : configOpen ? (
        <HarnessPickerConfigPage
          backTestId="composer-agent-config-back"
          testId="composer-agent-config-menu"
          onBack={() => {
            setConfigOpen(false);
            setModelSearch("");
          }}
        >
          {configContent}
        </HarnessPickerConfigPage>
      ) : (
        <HarnessPickerConfigRow
          label={nativeAgent?.displayName ?? harnessLabel ?? "Session"}
          value={routingOn ? SMART_ROUTING_LABEL : (modelSummary ?? "Default")}
          open={configOpen}
          onOpenChange={setConfigOpen}
          isMobile={isMobile}
          disabled={busy || pendingModelChange !== null}
          valueTestId="composer-agent-model-summary"
          testId="composer-agent-edit"
          configTestId="composer-agent-config-menu"
        >
          {configContent}
        </HarnessPickerConfigRow>
      )}
    </HarnessPicker>
  );
  return (
    <>
      {picker}
      {consent && (
        <ExecutionPermissionDialog
          target="This chat"
          settings={BROADER_CODEX_SETTINGS}
          reason={consent.reason}
          action="Allow and switch"
          onCancel={() => setConsent(null)}
          onConfirm={() => {
            setConsent(null);
            void apply(() => switchHarness(consent.target, true), false, "harness");
          }}
        />
      )}
    </>
  );
}

/**
 * Label/value rows summarizing the session's live run-config, for the gear
 * icon's hover tooltip. Mirrors the new-session summary but with in-session
 * values. The Permissions row lives in the modal itself, not this summary.
 */
function useSessionConfigSummary({
  harnessLabel,
  showModels,
  showEffort,
  codexModelOptions,
  effectiveModel,
  modelLabel,
  costRoutingEligible,
}: {
  harnessLabel: string | null;
  showModels: boolean;
  showEffort: boolean;
  codexModelOptions: readonly NativeModelOption[];
  effectiveModel: string | null;
  modelLabel: string | null;
  costRoutingEligible: boolean;
}): { label: string; value: string }[] {
  const useChatStore = useConversationChatStore();
  const selectedEffort = useSessionEffort();
  const costControlModeOverride = useChatStore((s) => s.costControlModeOverride);
  const routingOn = costRoutingEligible && costControlModeOverride === "on";

  const rows: { label: string; value: string }[] = [];
  if (harnessLabel) rows.push({ label: "Harness", value: harnessLabel });
  if (showModels) {
    rows.push({
      label: "Model",
      value: routingOn ? SMART_ROUTING_LABEL : (modelLabel ?? "Default"),
    });
  }
  // Suppress Effort while routing is on: the router picks the model and its
  // effort per turn, so a pinned effort doesn't apply and would mislead.
  if (showEffort && !routingOn) {
    const effortValue = formatStatusEffortLabel(selectedEffort);
    if (effortValue) rows.push({ label: "Effort", value: effortValue });
  }
  if (!routingOn) {
    const source =
      findNativeModelOption(codexModelOptions, effectiveModel)?.source ??
      codexModelOptions.find((option) => option.source)?.source;
    rows.push(...modelConfigurationSourceRows(source));
  }
  return rows;
}

/**
 * The effort this conversation is actually at.
 *
 * `sessionReasoningEffort` is conversation-scoped, so two live conversations at
 * different efforts each read their own.
 */
function useSessionEffort(): string | null {
  const useChatStore = useConversationChatStore();
  return useChatStore((s) => s.sessionReasoningEffort);
}

/**
 * Resolve the session's live model + its picker option list from the store,
 * per harness family. Shared by the AgentPicker trigger, the gear config
 * modal, and the gear hover summary so all three agree on what "the current
 * model" is (the resolution differs by wrapper — see the inline notes).
 *
 * @param modelPickerKind Native picker family, or ``null`` for SDK/bundle.
 * @param codexModelOptions Server-provided model options (codex/cursor/…).
 */
function useResolvedComposerModel(
  modelPickerKind: NativeModelPickerKind | null,
  codexModelOptions: readonly NativeModelOption[],
  modelLabelOptions: readonly NativeModelOption[],
  hostId: string | null | undefined,
) {
  const useChatStore = useConversationChatStore();
  const sessionId = useChatStore((s) => s.conversationId);
  const agentId = useChatStore((s) => s.boundAgentId);
  const harness = useChatStore((s) => s.sessionHarness);
  const sessionModelOverride = useChatStore((s) => s.sessionModelOverride);
  const sessionModelSeeded = useChatStore((s) => s.sessionModelSeeded);
  const llmModel = useChatStore((s) => s.llmModel);
  const nativeVendorOwnsModel = useChatStore((s) => s.nativeVendorOwnsModel);

  // Native model pickers populate from the snapshot's runner-backed
  // ``model_options`` field. Claude's rows are the aliases pinned to the
  // launch-time catalog; Codex carries richer effort metadata.
  const usesServerModelOptions =
    modelPickerKind === "claude" ||
    modelPickerKind === "codex" ||
    modelPickerKind === "cursor" ||
    modelPickerKind === "kiro" ||
    modelPickerKind === "pi" ||
    modelPickerKind === "opencode" ||
    modelPickerKind === "devin" ||
    modelPickerKind === "acp" ||
    modelPickerKind === "configured";
  const modelOptions: readonly {
    id: string;
    model?: string;
    label?: string;
    displayName?: string;
    isDefault?: boolean;
  }[] = usesServerModelOptions ? codexModelOptions : [];
  const isNativeModelPicker = modelPickerKind !== null;

  // The harness's own report is the display authority for claude-/codex-
  // native sessions: `llmModel` carries the verbatim reported model (the
  // launch's own report, or an in-pane switch), and the chip, the gear
  // highlight, and the hover summary all resolve from it alone. The user's
  // request (`sessionModelOverride`) is input, never display state — rendering
  // a request as if it were truth is exactly how a record/pane divergence hides.
  const isReportedModelPicker = modelPickerKind === "claude" || modelPickerKind === "codex";
  // The row the reported model maps to: its catalog row when one matches
  // exactly (by id or wire model), else the raw reported value itself — the
  // modal appends that as its own honest row rather than relabeling it onto
  // a same-family row of a different generation.
  const reportedRowId =
    isReportedModelPicker && llmModel
      ? (findNativeModelOption(codexModelOptions, llmModel)?.id ?? llmModel)
      : null;
  // Before the harness has reported anything (a routed session whose pane
  // has not started, a reload of one), the gear seeds from the session's
  // own REQUEST so the pick the user (or the router) made is what the row
  // offers to edit — a request is never display truth, but it is the draft.
  // The moment a report exists it wins, so a request the pane never took
  // can't masquerade as the active model.
  const requestedRowId =
    isReportedModelPicker && sessionModelOverride
      ? (findNativeModelOption(codexModelOptions, sessionModelOverride)?.id ?? sessionModelOverride)
      : null;
  // cursor mirrors its live TUI model into ``model_override``; kiro sets it
  // on a web pick (which also drives a live ``/model`` switch); opencode/pi
  // mirror both ways into ``model_override``. Those wrappers keep their
  // override-derived surface until they adopt reported-model semantics.
  // SDK/bundle agents (no native picker) resolve the session override or the
  // bound default.
  const pickerSelectedModel = isReportedModelPicker
    ? (reportedRowId ?? requestedRowId)
    : (sessionModelOverride ?? llmModel);
  const effectiveModel = sessionModelSeeded
    ? (sessionModelOverride ?? llmModel)
    : nativeVendorOwnsModel
      ? modelPickerKind === "cursor" || modelPickerKind === "kiro"
        ? sessionModelOverride
        : modelPickerKind === "opencode" || modelPickerKind === "pi" || modelPickerKind === "devin"
          ? (sessionModelOverride ?? llmModel)
          : null
      : isReportedModelPicker
        ? llmModel
        : (sessionModelOverride ?? llmModel);
  const {
    label: modelLabel,
    loading: modelLabelLoading,
    unavailable: modelLabelUnavailable,
  } = useSessionModelLabel(
    { sessionId, hostId: hostId ?? null, agentId, harness },
    effectiveModel,
    modelLabelOptions,
    usesServerModelOptions,
    hostId !== undefined &&
      !sessionModelSeeded &&
      (!isReportedModelPicker || effectiveModel === llmModel),
    codexModelOptions,
  );
  return {
    llmModel,
    usesServerModelOptions,
    modelOptions,
    isNativeModelPicker,
    pickerSelectedModel,
    effectiveModel,
    modelLabel,
    modelLabelLoading,
    modelLabelUnavailable,
  };
}
