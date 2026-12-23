// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { lazy, Suspense, useState } from "react";
import { FileDiffIcon } from "lucide-react";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { CodeBlock } from "@/components/ai-elements/code-block";
import { ContentSkeleton } from "@/components/ui/loading";
import { WorkspaceControlHeader } from "@/components/ui/workspace-control-header";
import { useAgentFileDiff } from "@/hooks/useFileDiff";
import { useSession } from "@/hooks/useSession";
import { useCapturedChanges } from "@/hooks/useWorkspaceComparisons";
import { isExplorerInternalPath, parentPath } from "@/lib/explorerOperations";
import { useResourceViewState } from "@/lib/panelFolder";
import { joinBrowseLocation } from "@/lib/workspacePaths";
import { FlatFileList } from "./FlatFileList";
import { FileLocationLabel } from "./WorkspaceSelector";

const MonacoDiffViewer = lazy(() =>
  import("./MonacoDiffViewer").then((module) => ({ default: module.MonacoDiffViewer })),
);

/** A virtual Finder selection. Neither the directory nor the selected file is a live resource. */
export function CapturedChanges({
  viewId,
  sessionId,
  turnId,
  active,
}: {
  viewId: string;
  sessionId: string;
  turnId: string;
  active: boolean;
}) {
  const { session } = useSession(sessionId);
  const listing = useCapturedChanges(sessionId, turnId, active);
  const [selected, setSelected] = useResourceViewState<string | null>(
    sessionId,
    viewId,
    "captured-file:" + turnId,
    null,
  );
  const [expanded, setExpanded] = useState(true);
  const files = listing.isSuccess
    ? listing.data.data.filter(
        (file) =>
          !!file.path &&
          !isExplorerInternalPath(file.path) &&
          !file.path.split("/").includes("..") &&
          file.path.startsWith("/") === (file.outside_workspace === true),
      )
    : [];
  const file = files.find((row) => row.path === selected) ?? files[0];
  const path = file?.path;
  const canonicalTurn = listing.data?.turn_id;
  const directory = file?.outside_workspace
    ? parentPath(file.path)
    : joinBrowseLocation(session?.workspace ?? "", parentPath(path ?? ""));
  const displayPath = file?.outside_workspace
    ? path
    : joinBrowseLocation(session?.workspace ?? "", path ?? "");
  const diff = useAgentFileDiff(sessionId, path ?? null, {
    enabled: active && !!path,
    lastTurn: true,
    turnId: canonicalTurn,
  });
  const turn = listing.data?.turns?.find((row) => row.id === canonicalTurn);
  const title = listing.data?.shared_response
    ? "Shared Codex turn"
    : turn?.initiating_message?.excerpt || "Captured changes";
  const loading = <ContentSkeleton label="Loading diff…" rows={3} />;
  return (
    <div
      data-resource-view={viewId}
      className="flex h-full min-h-0 flex-col overflow-hidden bg-card"
    >
      <WorkspaceControlHeader>
        <HeaderActionButton
          toolbar
          aria-label="Changes"
          data-explorer-search-mode="changes"
          aria-pressed={expanded}
          tooltip={expanded ? "Hide changed files" : "Show changed files"}
          onClick={() => setExpanded(!expanded)}
        >
          <FileDiffIcon />
        </HeaderActionButton>
        <span className="flex min-w-0 flex-1 items-center gap-1 text-ui" title={directory}>
          <FileLocationLabel hostLabel="Captured" path={directory || "Workspace"} />
        </span>
        <span className="max-w-[45%] truncate text-ui text-muted-foreground" title={title}>
          {title}
        </span>
      </WorkspaceControlHeader>
      {expanded && path && (
        <section
          aria-label="Changed files"
          className="max-h-[35%] shrink-0 overflow-y-auto border-b p-2"
        >
          <FlatFileList
            files={files}
            capturedPath={path}
            onFileSelect={setSelected}
            groupDirectories
            showHidden
            onShowHidden={() => {}}
            searchQuery=""
            sort="alpha"
            isLoading={false}
            isError={false}
            error={null}
            conversationId={sessionId}
          />
        </section>
      )}
      <section
        data-testid="file-viewer"
        aria-label="Captured diff"
        className="flex min-h-0 flex-1 flex-col"
      >
        {path && (
          <div className="truncate border-b px-3 py-2 text-ui" title={displayPath}>
            {displayPath}
          </div>
        )}
        {listing.isPending ? (
          loading
        ) : listing.isError ||
          !path ||
          diff.isError ||
          (diff.data && diff.data.turn_id !== canonicalTurn) ? (
          <p role="alert" className="p-3 text-sm text-destructive">
            {listing.error?.message ??
              diff.error?.message ??
              "The selected turn capture is unavailable."}
          </p>
        ) : !diff.data ? (
          loading
        ) : diff.data.patch ? (
          <div className="min-h-0 flex-1 overflow-auto">
            <CodeBlock code={diff.data.patch} language="diff" className="rounded-none border-0" />
          </div>
        ) : (
          <Suspense fallback={loading}>
            <MonacoDiffViewer
              key={path}
              path={path}
              conversationId={sessionId}
              before={diff.data.before}
              after={diff.data.after}
              layout="unified"
              hideWhitespace={false}
              wrapLines={false}
              comments={[]}
              allowComments={false}
              activeSelection={null}
              onSetActiveSelection={() => {}}
            />
          </Suspense>
        )}
      </section>
    </div>
  );
}
