// Modified for Triune; inherited notices remain applicable.
import { ArrowUpIcon } from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useHosts } from "@/hooks/useHosts";
import { useSession } from "@/hooks/useSession";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled } from "@/lib/capabilities";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse } from "@/lib/sessionsApi";
import {
  ResourceViewIdContext,
  usePanelFolder,
  useResourceViewState,
  panelFolderKey,
  setPanelFolder,
} from "@/lib/panelFolder";
import { WorkbenchWorkspaceProvider, type WorkbenchWorkspace } from "@/lib/workbenchWorkspace";
import { joinBrowseLocation } from "@/lib/workspacePaths";
import {
  getWorkspaceComparison,
  capturedTurnComparison,
  InitialChangesComparisonContext,
  setWorkspaceComparison,
  type WorkspaceComparison,
} from "@/lib/workspaceComparison";
import { getExplorerGitScope, setExplorerGitScope } from "@/lib/explorerGitScope";
import { TooltipButton } from "@/components/ui/tooltip";
import { FilesPanel } from "@/shell/FilesPanel";
import { CapturedChanges } from "@/shell/CapturedChanges";
import { FileViewer } from "@/shell/FileViewer";
import { LazyPullRequestPanel as PullRequestPanel } from "@/shell/LazyPullRequestPanel";
import { WorkspaceSelectionDialog } from "@/shell/WorkspaceSelectionDialog";
import { WorkspaceSelector } from "@/shell/WorkspaceSelector";
import { parentOf } from "@/shell/WorkspacePicker";
import {
  FileViewerContext,
  type ExplorerContentSearchRequest,
  type FileNavigationGuard,
  type FilePosition,
  type OpenFileOptions,
} from "@/shell/FileViewerContext";
import type { ChangedSort } from "@/shell/FlatFileList";
import type { PdfDestination } from "@/lib/fileDocumentDestination";

export interface ResourceOpenFileOptions extends OpenFileOptions {
  workspace?: WorkbenchWorkspace;
  sourceViewId: string;
  comparison?: WorkspaceComparison;
}
export interface ResourceViewProps {
  revealRequest?: { path: string; token: string };
  viewId: string;
  active?: boolean;
  annotationControl?: ReactNode;
  contentSearchRequest?: ExplorerContentSearchRequest;
  kind: "files" | "changes" | "preview" | "pr";
  initialChangesOnly?: boolean;
  capturedTurnId?: string;
  workspace?: WorkbenchWorkspace;
  /** Explicit comment/captured-change owner; the sidebar can choose one when absent. */
  conversationId?: string;
  path?: string;
  commentId?: string;
  initialDiff?: boolean;
  linkRequestId?: string;
  position?: FilePosition;
  pdfDestination?: PdfDestination;
  comparisonScope?: "files" | "changes";
  onOpenFile: (path: string, options: ResourceOpenFileOptions) => void;
  onKeepOpen?: () => void;
  /** Browse the changed-file list in this editor after its draft guard accepts. */
  onBrowseChangedFile?: (path: string) => void;
  onRevealInExplorer?: (path: string) => void;
  onWorkspaceChange?: (workspace: WorkbenchWorkspace) => boolean | void | Promise<boolean | void>;
  registerNavigationGuard?: (guard: FileNavigationGuard) => () => void;
  onClose?: () => void;
}

/** A captured resource target; the shell owns placement and accepted target changes. */
export function ResourceView(props: ResourceViewProps) {
  const initialChanges = useMemo(
    () => capturedTurnComparison(props.conversationId, props.capturedTurnId),
    [props.conversationId, props.capturedTurnId],
  );
  if (!props.workspace && !props.conversationId)
    return <p role="status">No resource target selected.</p>;
  if (props.kind === "files" && props.capturedTurnId && props.conversationId) {
    return (
      <ResourceViewIdContext.Provider value={props.viewId}>
        <WorkbenchWorkspaceProvider value={null}>
          <CapturedChanges
            viewId={props.viewId}
            sessionId={props.conversationId}
            turnId={props.capturedTurnId}
            active={props.active ?? true}
          />
        </WorkbenchWorkspaceProvider>
      </ResourceViewIdContext.Provider>
    );
  }
  return (
    <ResourceViewIdContext.Provider value={props.viewId}>
      <WorkbenchWorkspaceProvider
        value={
          props.workspace
            ? { ...props.workspace, chatSessionId: props.conversationId ?? null }
            : null
        }
      >
        <InitialChangesComparisonContext.Provider value={initialChanges}>
          <ResourceViewBody
            key={`${props.viewId}:${props.workspace?.id ?? props.conversationId}`}
            {...props}
          />
        </InitialChangesComparisonContext.Provider>
      </WorkbenchWorkspaceProvider>
    </ResourceViewIdContext.Provider>
  );
}

function ResourceViewBody({
  revealRequest,
  viewId,
  active = true,
  annotationControl,
  contentSearchRequest,
  kind,
  initialChangesOnly = false,
  capturedTurnId,
  workspace,
  conversationId,
  path,
  commentId,
  initialDiff,
  linkRequestId,
  position,
  pdfDestination,
  comparisonScope,
  onOpenFile,
  onKeepOpen,
  onBrowseChangedFile,
  onRevealInExplorer,
  onWorkspaceChange,
  registerNavigationGuard,
  onClose,
}: ResourceViewProps) {
  const inheritedContext = useContext(FileViewerContext);
  const serverInfo = useServerInfo();
  const { session } = useSession(conversationId);
  const owningHostId = workspace?.host_id ?? session?.hostId;
  const hosts = useHosts({ enabled: active && !!owningHostId, includeSandbox: true });
  const owner = workspace?.id ?? conversationId;
  const root = workspace?.root ?? session?.workspace ?? null;
  const folder = usePanelFolder(owner, root, viewId);
  const retention = kind === "files" || kind === "changes" ? "view" : "resource";
  const [showHidden, setShowHidden] = useResourceViewState(
    owner,
    viewId,
    "hidden",
    false,
    retention,
  );
  const [changesOnly, setChangesOnly] = useResourceViewState(
    owner,
    viewId,
    "changesOnly",
    initialChangesOnly || kind === "changes",
    retention,
  );
  const filesView = changesOnly ? "changes" : "files";
  const [lastChangesRequest, setLastChangesRequest] = useResourceViewState<string | undefined>(
    owner,
    viewId,
    "lastChangesRequest",
    undefined,
    retention,
  );
  useLayoutEffect(() => {
    if (!active || !initialChangesOnly || !linkRequestId || lastChangesRequest === linkRequestId)
      return;
    setChangesOnly(true);
    setLastChangesRequest(linkRequestId);
  }, [
    active,
    initialChangesOnly,
    linkRequestId,
    lastChangesRequest,
    setChangesOnly,
    setLastChangesRequest,
  ]);
  const [sort, setSort] = useResourceViewState<ChangedSort>(
    owner,
    viewId,
    "sort",
    "alpha",
    retention,
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const guardRef = useRef<FileNavigationGuard | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const registerGuard = useCallback(
    (guard: FileNavigationGuard) => {
      guardRef.current = guard;
      const unregister = registerNavigationGuard?.(guard);
      return () => {
        if (guardRef.current === guard) guardRef.current = undefined;
        unregister?.();
      };
    },
    [registerNavigationGuard],
  );
  const guardTransition = useCallback((apply: () => void) => {
    if (guardRef.current) guardRef.current("", undefined, apply);
    else apply();
  }, []);
  const openFile = useCallback(
    (nextPath: string, options?: OpenFileOptions) => {
      const scope = kind === "files" || kind === "changes" ? filesView : comparisonScope;
      const comparison = getWorkspaceComparison(
        {
          workspaceId: workspace?.id,
          conversationId,
          viewId,
          view: scope,
        },
        scope === "changes" ? capturedTurnComparison(conversationId, capturedTurnId) : undefined,
      );
      onOpenFile(nextPath, {
        ...options,
        workspaceId: workspace?.id,
        workspace,
        sourceViewId: viewId,
        comparisonScope: scope,
        comparison,
      });
    },
    [
      workspace,
      conversationId,
      viewId,
      kind,
      filesView,
      comparisonScope,
      capturedTurnId,
      onOpenFile,
    ],
  );
  const context = useMemo(
    () => ({
      openFile,
      openContentSearch: inheritedContext?.openContentSearch,
      registerNavigationGuard: registerGuard,
      beforeWorkspaceChange: guardTransition,
      openGithubTab: () => {},
      isChangedPath: () => false,
      conversationId,
      workspaceRoot: root,
      workspaceHome: workspace?.home ?? null,
      sessionHostId: workspace?.host_id ?? session?.hostId,
      activeFilePath: path,
    }),
    [
      openFile,
      inheritedContext?.openContentSearch,
      registerGuard,
      guardTransition,
      conversationId,
      workspace,
      root,
      session?.hostId,
      path,
    ],
  );

  async function changeLocation(hostId: string, nextRoot: string) {
    if (!workspace || !onWorkspaceChange) return false;
    setBusy(true);
    setError(null);
    try {
      const response = await authenticatedFetch("/v1/workbench-workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host_id: hostId, root: nextRoot }),
      });
      if (!response.ok) throw await apiErrorFromResponse(response);
      const next = (await response.json()) as WorkbenchWorkspace;
      if (!next?.id || typeof next.root !== "string" || !Array.isArray(next.capabilities))
        throw new Error("The server returned an invalid workspace identity.");
      if (!mounted.current) return false;
      const capturedNext = { ...next, chatSessionId: null };
      const apply = async () => {
        const accepted = await onWorkspaceChange(capturedNext);
        if (accepted === false) return false;
        if (next.id !== workspace.id && (kind === "files" || kind === "changes")) {
          for (const view of ["files", "changes"] as const) {
            const scope = { conversationId, viewId, view };
            const comparison = getWorkspaceComparison({ ...scope, workspaceId: workspace.id });
            setWorkspaceComparison({ ...scope, workspaceId: next.id }, comparison);
          }
        }
        setPanelFolder(panelFolderKey(next.id, viewId)!, null);
        return true;
      };
      if (registerNavigationGuard) return await apply();
      const guard = guardRef.current;
      if (!guard) return await apply();
      const accepted = await new Promise<boolean>((resolve) => {
        guard(
          "",
          { workspaceId: next.id },
          () => resolve(true),
          () => resolve(false),
        );
      });
      return accepted ? await apply() : false;
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
      throw failure;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const selectedHost = hosts.data?.find((host) => host.host_id === owningHostId);
  const hostLabel = selectedHost?.name ?? owningHostId ?? workspace?.target_kind ?? "Host";
  const unavailable = workspace?.available === false || selectedHost?.status === "offline";
  const browsingFinderFolder = retention === "view" && !!folder;
  const selectedPath =
    workspace && !folder.startsWith("/")
      ? joinBrowseLocation(workspace.root, folder)
      : folder || root || "";
  const parentPath = parentOf(selectedPath);
  const locationControls = workspace ? (
    <div className="flex min-w-0 items-center gap-1">
      <TooltipButton
        type="button"
        aria-label="Up one folder"
        disabled={
          busy ||
          !parentPath ||
          (!browsingFinderFolder && (!onWorkspaceChange || !workspace.host_id))
        }
        className="flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted disabled:opacity-40"
        onClick={() => {
          if (browsingFinderFolder && parentPath) {
            setPanelFolder(
              panelFolderKey(workspace.id, viewId)!,
              parentPath === workspace.root ? null : parentPath,
            );
          } else if (workspace.host_id && parentPath)
            void changeLocation(workspace.host_id, parentPath).catch((failure) => {
              if (mounted.current)
                setError(failure instanceof Error ? failure.message : String(failure));
            });
        }}
      >
        <ArrowUpIcon className="size-3.5" viewBox="0 -0.625 24 24" />
      </TooltipButton>
      <WorkspaceSelector
        hostLabel={selectedHost?.name ?? workspace.host_id ?? workspace.target_kind}
        path={selectedPath}
        disabled={busy || !onWorkspaceChange}
        onClick={() => setPickerOpen(true)}
      />
    </div>
  ) : null;
  return (
    <FileViewerContext.Provider value={context}>
      <div
        className="flex h-full min-h-0 flex-col"
        data-resource-view={viewId}
        data-view-retain={pickerOpen || busy || undefined}
      >
        {hosts.error && (
          <p role="alert" className="px-2 text-xs text-destructive">
            Could not load hosts: {hosts.error.message}
          </p>
        )}
        {error && (
          <p role="alert" className="px-2 text-xs text-destructive">
            {error}
          </p>
        )}
        {unavailable && (
          <p role="status" className="px-2 text-xs text-muted-foreground">
            Location unavailable: {workspace?.host_id ?? workspace?.target_kind} · {root}
          </p>
        )}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {(kind === "files" || kind === "changes") && (
            <FilesPanel
              contentSearchRequest={contentSearchRequest}
              revealRequest={revealRequest}
              locationControls={locationControls}
              viewId={viewId}
              active={active}
              conversationId={conversationId}
              workspaceId={workspace?.id}
              view={filesView}
              flatView={changesOnly}
              onChangesOnlyChange={setChangesOnly}
              showContentSearch={isFeatureEnabled(serverInfo, "workspace_content_search")}
              onFileSelect={openFile}
              showHidden={showHidden}
              onShowHiddenChange={setShowHidden}
              sort={sort}
              onSortChange={setSort}
              frameless
              hideLocation={!!workspace}
            />
          )}
          {kind === "pr" && (
            <PullRequestPanel
              locationControls={locationControls}
              hideLocation={!!workspace}
              active={active}
              viewId={viewId}
              conversationId={conversationId ?? ""}
            />
          )}
          {kind === "preview" &&
            (path ? (
              <FileViewer
                hostLabel={hostLabel}
                annotationControl={annotationControl}
                viewId={viewId}
                conversationId={conversationId ?? ""}
                agentId={session?.agentId ?? null}
                recipientValid={!!conversationId}
                workspaceId={workspace?.id}
                path={path}
                commentId={commentId}
                initialDiff={initialDiff}
                linkRequestId={linkRequestId}
                position={position}
                pdfDestination={pdfDestination}
                comparisonScope={comparisonScope}
                permissionLevel={workspace?.permission_level ?? session?.permissionLevel}
                open
                active={active}
                mediaActive={active}
                syncUrl={false}
                frameless
                onKeepOpen={onKeepOpen}
                onClose={() => guardTransition(() => onClose?.())}
                onNavigateTo={onBrowseChangedFile}
                onRevealInExplorer={onRevealInExplorer}
              />
            ) : (
              <p role="status" className="p-3 text-sm">
                No file selected.
              </p>
            ))}
        </div>
        {workspace && (
          <WorkspaceSelectionDialog
            open={pickerOpen}
            hostId={workspace.host_id}
            hostLabel={selectedHost?.name ?? workspace.host_id ?? workspace.target_kind}
            initialPath={selectedPath}
            onOpenChange={setPickerOpen}
            busy={busy}
            onConfirm={({ hostId, path: nextRoot }) => {
              if (!hostId) throw new Error("Select an available host for this workspace.");
              return changeLocation(hostId, nextRoot);
            }}
          />
        )}
      </div>
    </FileViewerContext.Provider>
  );
}

/** Copy opening choices once; a preview never follows its source Explorer. */
export function inheritResourceViewState(
  sourceViewId: string,
  viewId: string,
  workspaceId: string | undefined,
  view: "files" | "changes",
  conversationId?: string,
  comparison?: WorkspaceComparison,
) {
  const source = { workspaceId, conversationId, viewId: sourceViewId, view };
  const target = { workspaceId, conversationId, viewId, view };
  setWorkspaceComparison(target, comparison ?? getWorkspaceComparison(source));
  setExplorerGitScope(target, getExplorerGitScope(source));
}
