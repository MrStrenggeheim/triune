// Modified for Triune.
import { ContextReferenceNavigationContext } from "@/lib/contextReferenceNavigation";
import { SplitDirection } from "./dockViewport";
import type { ActivitySource } from "./ActivityView";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useStableCallback } from "@/hooks/useStableCallback";
import { useShallowStable } from "@/hooks/useShallowStable";
import type { WorkbenchWorkspace } from "@/lib/workbenchWorkspace";
import type { ExplorerContentSearchRequest, OpenFileOptions } from "@/shell/FileViewerContext";
import type { BackgroundTaskInfo } from "@/lib/types";
import type { AttachmentPreviewRequest } from "@/components/ChatAttachment";

export type WorkbenchViewKind =
  | "conversation"
  | "files"
  | "preview"
  | "changes"
  | "shells"
  | "terminal"
  | "agent-terminal"
  | "activity"
  | "automations"
  | "canvas"
  | "pr"
  | "browser"
  | "logs";

export const previewTabKinds: ReadonlySet<WorkbenchViewKind> = new Set(["preview"]);

export interface OpenWorkbenchView {
  kind: WorkbenchViewKind;
  attachment?: AttachmentPreviewRequest;
  originalAttachment?: AttachmentPreviewRequest;
  source?: ActivitySource;
  focusAgentId?: string;
  focusShellId?: string;
  conversationId?: string;
  workspace?: WorkbenchWorkspace;
  workspaceId?: string;
  commentId?: string;
  initialDiff?: boolean;
  capturedTurnId?: string;
  linkRequestId?: string;
  unavailableReason?: string;
  path?: string;
  terminalId?: string;
  shellResource?: BackgroundTaskInfo;
  title?: string;
  fileOptions?: OpenFileOptions;
  sourceViewId?: string;
  contentSearch?: Omit<ExplorerContentSearchRequest, "token"> & { scope?: string };
  terminalOwner?: "workspace" | "conversation";
  retainedActivity?: { name: string; state: string; entryIds: string[] };
  legacySessionResource?: boolean;
}

export interface OpenConversationOptions {
  sourceViewId?: string;
  mode?: "layout" | "tab" | "beside" | "preferred";
  beside?: boolean;
  messageId?: string;
  title?: string;
  focusComposer?: "side-chat" | false;
}

export interface ComposerFocusRequest {
  id: number;
  conversationId: string;
  viewId: string;
  scopeKey: string;
  waitForEditable?: boolean;
}

interface ComposerFocus {
  request: ComposerFocusRequest | null;
  consume: (id: number) => boolean;
  capture?: () => () => boolean;
  requestSideChat?: (id: string) => void;
}
export const ComposerFocusContext = createContext<ComposerFocus | null>(null);
export function useWorkbenchComposerFocus() {
  return useContext(ComposerFocusContext);
}

export interface WorkbenchActions {
  composerFocus?: ComposerFocus;
  openConversation: (id: string, options?: OpenConversationOptions) => void;
  openView: (request: OpenWorkbenchView, options?: { beside?: boolean; previewTab?: true }) => void;
  focusedConversationId?: string;
  focusedViewKind?: string;
  layoutOwnerConversationId?: string | null;
  openConversationIds?: readonly string[];
}

const WorkbenchContext = createContext<WorkbenchActions | null>(null);
type WorkbenchNavigationActions = Pick<WorkbenchActions, "openConversation" | "openView">;
const WorkbenchActionsContext = createContext<WorkbenchNavigationActions | null>(null);

export function WorkbenchProvider({
  value,
  children,
  splitDirection = "right",
}: {
  value: WorkbenchActions;
  children: ReactNode;
  splitDirection?: "right" | "bottom" | null;
}) {
  const openConversation = useStableCallback(value.openConversation);
  const openView = useStableCallback(value.openView);
  const actions = useMemo(() => ({ openConversation, openView }), [openConversation, openView]);
  const openConversationIds = useShallowStable(value.openConversationIds);
  const focusedConversationId = value.focusedConversationId;
  const focusedViewKind = value.focusedViewKind;
  const layoutOwnerConversationId = value.layoutOwnerConversationId;
  const selection = useMemo(
    () => ({
      ...actions,
      focusedConversationId,
      focusedViewKind,
      layoutOwnerConversationId,
      openConversationIds,
    }),
    [
      actions,
      focusedConversationId,
      focusedViewKind,
      layoutOwnerConversationId,
      openConversationIds,
    ],
  );
  return (
    <WorkbenchActionsContext.Provider value={actions}>
      <ComposerFocusContext.Provider value={value.composerFocus ?? null}>
        <SplitDirection.Provider value={splitDirection}>
          <WorkbenchContext.Provider value={selection}>{children}</WorkbenchContext.Provider>
        </SplitDirection.Provider>
      </ComposerFocusContext.Provider>
    </WorkbenchActionsContext.Provider>
  );
}

/** Attach the originating dock view before a menu, portal or async lookup changes focus. */
export function ViewNavigationScope({ viewId, children }: { viewId: string; children: ReactNode }) {
  const references = useContext(ContextReferenceNavigationContext);
  const scopedReferences = useMemo(
    () =>
      references && {
        ...references,
        openConversation: (id: string, options?: OpenConversationOptions) =>
          references.openConversation(id, { ...options, sourceViewId: viewId }),
      },
    [references, viewId],
  );
  const parent = useContext(WorkbenchContext);
  const navigation = useContext(WorkbenchActionsContext);
  const actions = useMemo<WorkbenchNavigationActions | null>(
    () =>
      navigation && {
        openView: (request, options) =>
          navigation.openView({ sourceViewId: viewId, ...request }, options),
        openConversation: (id, options) =>
          navigation.openConversation(id, { sourceViewId: viewId, ...options }),
      },
    [navigation, viewId],
  );
  const value = useMemo(() => parent && actions && { ...parent, ...actions }, [parent, actions]);
  return (
    <WorkbenchActionsContext.Provider value={actions}>
      <WorkbenchContext.Provider value={value}>
        <ContextReferenceNavigationContext.Provider value={scopedReferences}>
          {children}
        </ContextReferenceNavigationContext.Provider>
      </WorkbenchContext.Provider>
    </WorkbenchActionsContext.Provider>
  );
}

export function useWorkbench() {
  return useContext(WorkbenchContext);
}

/** Navigation consumers do not subscribe to focused/open conversation changes. */
export function useWorkbenchActions() {
  return useContext(WorkbenchActionsContext);
}
