import { ContentSkeleton } from "@/components/ui/loading";
import { WorkspaceControlHeader } from "@/components/ui/workspace-control-header";
import { conversationDisplayLabel } from "@/shell/sidebarNav";
// Modified for Triune.
import { memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ShareIcon,
  InfoIcon,
  GitForkIcon,
  SquareIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { MobileViewNavigation } from "./MobileViewsSheet";
import { ScopedConversationSurface } from "./ScopedConversationSurface";
import { ScopedConversationTerminal } from "./ScopedConversationTerminal";
import { ViewModeToggle } from "@/shell/ViewModeToggle";
import { ConversationScopeContext } from "@/components/chat/conversationScope";
import { AgentInfoContent } from "@/components/AgentInfo";
import { ConversationHeaderStatus } from "@/components/ConversationHeaderStatus";
import { PermissionsModal } from "@/components/PermissionsModal";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TooltipButton } from "@/components/ui/tooltip";
import { useSession } from "@/hooks/useSession";
import { SidebarDataContext } from "@/hooks/useSidebarData";
import { useSessionAgent } from "@/hooks/useAgents";
import { useSessionActionRestrictions } from "@/hooks/useSessionActionRestrictions";
import { useRunnerHealthRegistration } from "@/hooks/RunnerHealthProvider";
import type { Conversation } from "@/hooks/useConversations";
import { useCanEdit } from "@/hooks/usePermissions";
import { useBrowserAgentRelay } from "@/hooks/useBrowserAgentRelay";
import { useUiOpenFile } from "@/hooks/useUiOpenFile";
import { useQueryClient } from "@tanstack/react-query";
import {
  WORKSPACE_ENVIRONMENT_STALE_TIME_MS,
  type WorkspaceEnvironment,
} from "@/hooks/useWorkspaceChangedFiles";
import { FileViewerContext } from "@/shell/FileViewerContext";
import { nativeCodingAgentForSubagentWrapper, WRAPPER_LABEL_KEY } from "@/lib/nativeCodingAgents";
import { isEditorLevel, isOwnerLevel, workspaceSharingBlocked } from "@/lib/permissionsApi";
import { HeaderConversationMenu } from "@/shell/HeaderConversationMenu";
import {
  ComposerShelfVisibilityProvider,
  ComposerShelfMenuItems,
  useComposerShelfMenuCloseAutoFocus,
} from "@/components/composer/ComposerShelfVisibility";
import { ForkDialogContextProvider } from "@/shell/ForkDialogContext";
import { ForkSessionDialog } from "@/shell/ForkSessionDialog";
import { ContextSearchBar } from "@/shell/ContextSearchBar";
import { useContextSearch } from "@/shell/ContextSearchContext";
import { useWorkbenchActions } from "./WorkbenchContext";
import { middleClickHandlers } from "@/lib/middleClick";
import { ScopedChatStoreProvider, useConversationChatStore } from "./ScopedChatStore";
import { useViewCommands } from "./viewCommands";
import type { ActionCommand } from "@/shell/contextSearch/actions";
import type { Session } from "@/lib/types";

export function conversationBranchSource(
  session: Pick<Session, "branch" | "labels" | "parentSessionId">,
): string | null {
  return (
    session.branch?.source_conversation_id ??
    session.labels?.["triune.branch.source_conversation_id"] ??
    session.labels?.["triune.side_chat.source_id"] ??
    session.labels?.["triune.fork.source_id"] ??
    session.parentSessionId ??
    null
  );
}

function BreadcrumbTitle({ id, fallback }: { id: string; fallback: string }) {
  // Automatic naming can reach the tab's list row before the session snapshot.
  const row = useContext(SidebarDataContext)?.loadedRows.find((item) => item.id === id);
  const navigation = useContext(MobileViewNavigation);
  const title = <span className="min-w-0 truncate">{row?.title || fallback}</span>;
  if (!navigation) return title;
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-(--list-row-min-height) min-w-11 shrink gap-1 border-0 px-0 text-sm"
      aria-haspopup="dialog"
      aria-expanded={navigation.expanded}
      aria-description="Switch or open views"
      onClick={(event) => navigation.open(event.currentTarget)}
    >
      {title}
      <ChevronDownIcon aria-hidden data-icon-size="custom" className="size-3" />
    </Button>
  );
}

function Ancestor({ id, seen }: { id: string; seen: string[] }) {
  const { session } = useSession(id);
  const workbench = useWorkbenchActions();
  if (!session || seen.includes(id) || seen.length >= 16) return null;
  const parent = conversationBranchSource(session);
  return (
    <>
      {parent && <Ancestor id={parent} seen={[...seen, id]} />}
      <TooltipButton
        className="min-w-0 max-w-32 truncate text-muted-foreground hover:text-foreground"
        onClick={() => workbench?.openConversation(id, { mode: "tab" })}
        {...middleClickHandlers(() => workbench?.openConversation(id, { mode: "tab" }))}
        tooltip={conversationDisplayLabel({ ...session, labels: session.labels ?? {} })}
      >
        {conversationDisplayLabel({ ...session, labels: session.labels ?? {} })}
      </TooltipButton>
      <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" />
    </>
  );
}

const ConversationSurface = memo(ScopedConversationSurface);

function ConversationSearchBar({ conversationId }: { conversationId: string }) {
  const search = useContextSearch();
  return search?.open && search.activeSessionId === conversationId ? (
    <ContextSearchBar contained />
  ) : null;
}

export const ConversationView = memo(function ConversationView({
  conversationId,
  visible = true,
  workspaceManaged = false,
  onSessionTitle,
  focused,
  children,
}: {
  conversationId: string;
  visible?: boolean;
  workspaceManaged?: boolean;
  onSessionTitle?: (id: string, title: string) => void;
  focused: boolean;
  children?: ReactNode;
}) {
  const isFocused = visible && focused;
  return (
    <ScopedChatStoreProvider
      key={conversationId}
      conversationId={conversationId}
      visible={visible}
      workspaceManaged={workspaceManaged}
      focused={isFocused}
    >
      <ComposerShelfVisibilityProvider>
        <ScopedConversationTerminal key={conversationId} conversationId={conversationId}>
          <ConversationViewContent
            onSessionTitle={onSessionTitle}
            conversationId={conversationId}
            visible={visible}
            focused={isFocused}
          >
            {children}
          </ConversationViewContent>
        </ScopedConversationTerminal>
      </ComposerShelfVisibilityProvider>
    </ScopedChatStoreProvider>
  );
});

const ConversationViewContent = memo(function ConversationViewContent({
  conversationId,
  onSessionTitle,
  visible,
  focused,
  children,
}: {
  conversationId: string;
  onSessionTitle?: (id: string, title: string) => void;
  visible: boolean;
  focused: boolean;
  children?: ReactNode;
}) {
  const useChatStore = useConversationChatStore();
  const onShelfMenuCloseAutoFocus = useComposerShelfMenuCloseAutoFocus();
  const navigation = useContext(MobileViewNavigation);
  const { session, error } = useSession(conversationId);
  const sessionTitle =
    session && conversationDisplayLabel({ ...session, labels: session.labels ?? {} });
  useEffect(() => {
    if (sessionTitle) onSessionTitle?.(conversationId, sessionTitle);
  }, [conversationId, sessionTitle, onSessionTitle]);
  const { data: agent } = useSessionAgent(conversationId);
  const canEdit = useCanEdit(conversationId);
  const fileContext = useContext(FileViewerContext);
  const queryClient = useQueryClient();
  const canBrowseWorkspace =
    isEditorLevel(session?.permissionLevel ?? null) || session?.shareWorkspaceFiles === true;
  const openRequestedFile = useCallback(
    (path: string) => {
      const cached = queryClient.getQueryState<WorkspaceEnvironment>([
        "workspace-environment",
        conversationId,
      ]);
      // The captured open action resolves the workspace when a file is requested.
      if (
        cached?.data?.available === false &&
        !cached.isInvalidated &&
        Date.now() - cached.dataUpdatedAt < WORKSPACE_ENVIRONMENT_STALE_TIME_MS
      )
        return;
      fileContext?.openFile(path);
    },
    [conversationId, fileContext, queryClient],
  );
  useUiOpenFile(conversationId, canBrowseWorkspace && fileContext !== null, openRequestedFile);
  useBrowserAgentRelay(canEdit ? conversationId : null, true);
  const restrictions = useSessionActionRestrictions(conversationId);
  const registrations = useMemo(() => [{ id: conversationId }], [conversationId]);
  useRunnerHealthRegistration(registrations);
  const [shareOpen, setShareOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [fork, setFork] = useState<{ upToItemId?: string; workspaceRecovery?: boolean } | null>(
    null,
  );
  const parent = session ? conversationBranchSource(session) : null;
  const canShare = isOwnerLevel(session?.permissionLevel ?? null);
  const shareDisabled = workspaceSharingBlocked(session?.workspace);
  const openShare = useCallback(() => {
    if (canShare && !shareDisabled) setShareOpen(true);
  }, [canShare, shareDisabled]);
  const openInfo = useCallback(() => setInfoOpen(true), []);
  const hasSession = !!session;
  const openFork = useCallback(
    (options?: { upToItemId?: string; workspaceRecovery?: boolean }) => {
      if (hasSession && !restrictions.forkDisabledReason) setFork(options ?? {});
    },
    [hasSession, restrictions.forkDisabledReason],
  );
  const forkContext = useMemo(
    () => ({
      currentSessionId: conversationId,
      canFork: hasSession,
      disabledReason: restrictions.forkDisabledReason,
      openForkDialog: openFork,
    }),
    [conversationId, hasSession, restrictions.forkDisabledReason, openFork],
  );
  const working = useChatStore(
    (state) =>
      state.status === "streaming" ||
      state.sessionStatus === "running" ||
      state.sessionStatus === "waiting",
  );
  const stop = useCallback(() => {
    if (canEdit) useChatStore.getState().stop();
  }, [canEdit, useChatStore]);
  const commands = useMemo<ActionCommand[]>(() => {
    if (!visible || !session) return [];
    const actions: ActionCommand[] = [
      {
        id: "conversation-info",
        label: "Conversation information",
        icon: InfoIcon,
        keywords: ["agent", "details"],
        run: openInfo,
      },
    ];
    if (canShare && !shareDisabled)
      actions.push({
        id: "conversation-share",
        label: "Share conversation",
        icon: ShareIcon,
        keywords: ["access", "permissions"],
        run: openShare,
      });
    if (!restrictions.forkDisabledReason)
      actions.push({
        id: "conversation-branch",
        label: "Branch conversation",
        icon: GitForkIcon,
        keywords: ["fork", "clone", "subchat"],
        run: () => openFork(),
      });
    if (canEdit && working)
      actions.push({
        id: "conversation-stop",
        label: "Stop conversation",
        icon: SquareIcon,
        keywords: ["interrupt", "cancel"],
        run: stop,
      });
    return actions;
  }, [
    visible,
    session,
    openInfo,
    canShare,
    shareDisabled,
    openShare,
    restrictions.forkDisabledReason,
    openFork,
    canEdit,
    working,
    stop,
  ]);
  useViewCommands(commands);
  const conversation: Conversation | null = session
    ? {
        id: session.id,
        object: "conversation",
        title: session.title,
        created_at: session.createdAt,
        updated_at: session.createdAt,
        labels: session.labels ?? {},
        permission_level: session.permissionLevel ?? null,
        workspace: session.workspace,
        host_id: session.hostId,
        agent_id: session.agentId,
        archived: session.archived,
        status:
          session.status === "waiting" || session.status === "launching"
            ? "running"
            : session.status,
      }
    : null;
  const header = (
    <WorkspaceControlHeader>
      <nav
        aria-label="Conversation ancestry"
        className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-sm"
      >
        {parent && <Ancestor id={parent} seen={[conversationId]} />}
        {sessionTitle != null ? (
          <BreadcrumbTitle id={conversationId} fallback={sessionTitle} />
        ) : error ? (
          <span className="min-w-0 truncate">Conversation unavailable</span>
        ) : (
          <ContentSkeleton label="Loading conversation…" rows={1} className="w-32 p-0" />
        )}
      </nav>
      {session && (
        <ConversationHeaderStatus
          conversationId={conversationId}
          active={visible}
          permissionLevel={session.permissionLevel}
          harness={session.harness ?? session.labels?.[WRAPPER_LABEL_KEY]}
          nativeSubagent={
            nativeCodingAgentForSubagentWrapper(session.labels?.[WRAPPER_LABEL_KEY]) !== undefined
          }
          hostId={session.parentSessionId || session.archived ? null : session.hostId}
        />
      )}
      <ViewModeToggle hotkeyEnabled={focused} alwaysVisible toolbar />
      {conversation && (
        <HeaderConversationMenu
          onSearch={navigation?.search}
          conversation={conversation}
          currentProject={session?.projectId ?? null}
          canShare={canShare}
          canFork={!!session}
          forkDisabledReason={restrictions.forkDisabledReason}
          shareDisabled={shareDisabled}
          shareDisabledReason="Workspace sharing is unavailable for this directory"
          onShare={openShare}
          onFork={() => openFork()}
          hasAgentInfo
          onAgentInfo={openInfo}
          workspaceItems={<ComposerShelfMenuItems conversationId={conversationId} />}
          onMenuCloseAutoFocus={onShelfMenuCloseAutoFocus}
        />
      )}
    </WorkspaceControlHeader>
  );

  return (
    <ConversationScopeContext.Provider value={conversationId}>
      <ForkDialogContextProvider value={forkContext}>
        <section
          className="workbench-conversation relative flex h-full min-h-0 flex-col"
          data-context-search-region="chat"
          data-session-id={conversationId}
        >
          {header}
          <ConversationSearchBar conversationId={conversationId} />
          <div className="relative min-h-0 flex-1 overflow-hidden flex flex-col">
            {children ?? <ConversationSurface conversationId={conversationId} visible={visible} />}
          </div>
        </section>
        <PermissionsModal
          sessionId={conversationId}
          workspace={session?.workspace}
          open={shareOpen}
          onOpenChange={setShareOpen}
        />
        {session && fork && (
          <ForkSessionDialog
            sourceSessionId={conversationId}
            sourceTitle={session.title}
            sourceWorkspace={session.workspace}
            sourceHostId={session.hostId}
            sourceGitBranch={session.gitBranch}
            {...fork}
            open
            onOpenChange={(open) => {
              if (!open) setFork(null);
            }}
          />
        )}
        <Dialog open={infoOpen} onOpenChange={setInfoOpen}>
          <DialogContent className="max-h-[80vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Conversation information</DialogTitle>
            </DialogHeader>
            <AgentInfoContent
              agent={agent}
              sessionId={conversationId}
              permissionLevel={session?.permissionLevel}
            />
          </DialogContent>
        </Dialog>
      </ForkDialogContextProvider>
    </ConversationScopeContext.Provider>
  );
});
