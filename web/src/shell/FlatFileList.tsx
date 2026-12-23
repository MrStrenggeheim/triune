// Modified for Triune.
import { ContentSkeleton } from "@/components/ui/loading";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  relativizeToWorkspace,
  RunnerOfflineError,
  type WorkspaceChangedFile,
} from "@/hooks/useWorkspaceChangedFiles";
import { RunnerAsleepHint } from "./RunnerAsleepHint";
import { cn } from "@/lib/utils";
import { TooltipButton, TooltipProvider } from "@/components/ui/tooltip";
import {
  FILE_RESULT_LIST_CLASS,
  FILE_ROW_CLASS,
  ROW_META_SLOT_CLASS,
  statusDescription,
} from "./fileStatusUtils";
import { useRevealMenu } from "./RevealInFileManager";
import { WorkspaceFileIcon } from "./WorkspaceFileIcon";
import { FileStatusMarker } from "./FileStatusMarker";
import type { OpenFileOptions } from "./FileViewerContext";
import { ExplorerRowActions, useExplorerRow, useExplorerTree } from "./ExplorerActions";
import { Fragment, useMemo, useState } from "react";
import { ChevronRightIcon, FolderIcon } from "lucide-react";
import { Minimatch } from "minimatch";
import { isExplorerInternalPath, parentPath } from "@/lib/explorerOperations";

export type { ChangedSort } from "@/lib/changedSort";
import type { ChangedSort } from "@/lib/changedSort";

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * Minimal file shape the comparator needs. Both `WorkspaceChangedFile`
 * (Changed list) and `WorkspaceFile` (All tree) satisfy it, so the two views
 * order files identically for a given sort.
 */
export interface SortableFile {
  name: string;
  path: string;
  bytes: number | null;
  modified_at: number | null;
}

export function compareChangedFiles(sort: ChangedSort) {
  return (a: SortableFile, b: SortableFile): number => {
    if (sort === "recent") {
      const am = a.modified_at;
      const bm = b.modified_at;
      if (am === null && bm === null) return a.path.localeCompare(b.path);
      if (am === null) return 1;
      if (bm === null) return -1;
      if (am !== bm) return bm - am;
      return a.path.localeCompare(b.path);
    }
    if (sort === "size") {
      const ab = a.bytes;
      const bb = b.bytes;
      if (ab === null && bb === null) return a.path.localeCompare(b.path);
      if (ab === null) return 1;
      if (bb === null) return -1;
      if (ab !== bb) return bb - ab;
      return a.path.localeCompare(b.path);
    }
    if (sort === "type") {
      const ae = fileExtension(a.name);
      const be = fileExtension(b.name);
      if (ae !== be) return ae.localeCompare(be);
      return a.path.localeCompare(b.path);
    }
    return a.path.localeCompare(b.path);
  };
}

function filenamePattern(
  query: string,
  caseSensitive: boolean,
  wholeWord: boolean,
  regex: boolean,
) {
  const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = "[\\p{L}\\p{M}\\p{N}\\p{Pc}\\u200c\\u200d]";
  try {
    return new RegExp(
      wholeWord && query ? `(?<!${word})(?:${source})(?!${word})` : source,
      caseSensitive ? "u" : "iu",
    );
  } catch (error) {
    if (error instanceof SyntaxError) return error;
    throw error;
  }
}

function FileListItem({
  file,
  capturedPath,
  isDeleted,
  showDirectory,
  onFileSelect,
  conversationId,
}: {
  file: WorkspaceChangedFile;
  capturedPath?: string;
  isDeleted: boolean;
  showDirectory: boolean;
  onFileSelect: (path: string, options?: OpenFileOptions) => void;
  conversationId: string | undefined;
}) {
  const reveal = useRevealMenu(isDeleted || capturedPath ? null : file.path);
  const explorer = useExplorerRow(file.path, false, isDeleted);
  const slash = file.path.lastIndexOf("/");
  const dir = slash > 0 ? file.path.slice(0, slash) : "";

  return (
    <li>
      <div
        {...(capturedPath ? {} : explorer.props)}
        onContextMenu={
          capturedPath ? undefined : (explorer.props.onContextMenu ?? reveal.onContextMenu)
        }
        className={cn(
          FILE_ROW_CLASS,
          "group",
          isDeleted ? "opacity-50" : "hover:bg-muted",
          (capturedPath ? capturedPath === file.path : explorer.selected || explorer.active) &&
            "bg-accent",
        )}
      >
        <TooltipButton
          type="button"
          className={cn("flex min-w-0 flex-1 items-baseline gap-1.5 text-left", "cursor-pointer")}
          onClick={() => onFileSelect(file.path)}
          aria-current={capturedPath === file.path || undefined}
          tooltip={`Open ${file.name}`}
          tooltipDescription={statusDescription(file.path, file.status)}
        >
          <WorkspaceFileIcon path={file.path} className="self-center" />
          <span className={cn("truncate text-ui", isDeleted && "line-through")}>{file.name}</span>
          {showDirectory && dir && (
            <span className="truncate text-muted-foreground text-sm">{dir}</span>
          )}
        </TooltipButton>
        {/* Fixed-width and always rendered: a variable diffstat ("+7 −1" vs
            "+1204 −318") would otherwise shift the copy button and status
            letter to a different x on every row. */}
        <span className={cn("flex shrink-0 items-center justify-end", ROW_META_SLOT_CLASS)}>
          {((file.lines_added ?? 0) !== 0 || (file.lines_removed ?? 0) !== 0) && (
            <span
              className="font-mono text-[10px]"
              aria-label={[
                file.lines_added !== null && `${file.lines_added} lines added`,
                file.lines_removed !== null && `${file.lines_removed} removed`,
              ]
                .filter(Boolean)
                .join(", ")}
            >
              {file.lines_added !== null && (
                <span className="text-green-600 dark:text-green-400">+{file.lines_added}</span>
              )}
              {file.lines_added !== null && file.lines_removed !== null && " "}
              {file.lines_removed !== null && (
                <span className="text-destructive">&minus;{file.lines_removed}</span>
              )}
            </span>
          )}
        </span>
        {capturedPath ? (
          <FileStatusMarker status={file.status} />
        ) : (
          <ExplorerRowActions
            path={file.path}
            deleted={isDeleted}
            bytes={file.bytes}
            marker={<FileStatusMarker status={file.status} />}
            conversationId={conversationId}
          />
        )}
        {reveal.menu}
      </div>
    </li>
  );
}

const NO_REPOSITORIES: string[] = [];

type RepositoryChangedFile = WorkspaceChangedFile & { repository?: string; git_ignored?: boolean };

function groupByDirectory(files: RepositoryChangedFile[], filterRoot: string) {
  const directories = new Map<string, RepositoryChangedFile[]>();
  for (const file of files) {
    const relative = relativizeToWorkspace(file.path, filterRoot);
    const path = relative.slice(0, relative.lastIndexOf("/") + 1);
    const entries = directories.get(path) ?? [];
    entries.push(file);
    directories.set(path, entries);
  }
  return [...directories].map(([path, entries]) => ({ path, files: entries }));
}

function filenameGlobs(input: string): Minimatch[] {
  const patterns: string[] = [];
  let start = 0;
  let braces = 0;
  for (let index = 0; index < input.length; index++) {
    switch (input[index]) {
      case "\\":
        index++;
        break;
      case "{":
        braces++;
        break;
      case "}":
        braces = Math.max(0, braces - 1);
        break;
      case ",":
        if (braces === 0) {
          patterns.push(input.slice(start, index));
          start = index + 1;
        }
        break;
    }
  }
  patterns.push(input.slice(start));
  return patterns
    .map((pattern) => pattern.trim())
    .filter(Boolean)
    .map(
      (pattern) =>
        new Minimatch(pattern.endsWith("/") ? `${pattern}**` : pattern, {
          braceExpandMax: 512,
          dot: true,
          matchBase: true,
          nocase: true,
          nocomment: true,
          nonegate: true,
          noext: true,
        }),
    );
}

export function FlatFileList({
  files,
  capturedPath,
  isLoading,
  isError,
  error,
  onFileSelect,
  showHidden,
  onShowHidden,
  searchQuery,
  caseSensitive = false,
  wholeWord = false,
  regex = false,
  useIgnore = true,
  include = "",
  exclude = "",
  filterRoot = "",
  groupDirectories = false,
  sort,
  conversationId,
  runnerWentOffline = false,
  emptyMessage = "No workspace changes yet",
  repositories = NO_REPOSITORIES,
  workspaceRoot = null,
}: {
  files: RepositoryChangedFile[] | undefined;
  /** Saved patches have no file operations or local reveal target. */
  capturedPath?: string;
  repositories?: string[];
  workspaceRoot?: string | null;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  onFileSelect: (path: string, options?: OpenFileOptions) => void;
  showHidden: boolean;
  onShowHidden: () => void;
  searchQuery: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  useIgnore?: boolean;
  include?: string;
  exclude?: string;
  filterRoot?: string;
  groupDirectories?: boolean;
  sort: ChangedSort;
  /** Session ID used to fetch file content for downloads. */
  conversationId: string | undefined;
  /**
   * The runner went offline after being connected (session status
   * "failed", e.g. host restarted) — show the reconnect hint. When the
   * session simply hasn't started yet (a new session also 503s) this is
   * false and we fall through to the normal empty state instead.
   */
  runnerWentOffline?: boolean;
  emptyMessage?: string;
}) {
  const [closedDirectories, setClosedDirectories] = useState<ReadonlySet<string>>(() => new Set());
  const pattern = useMemo(
    () => filenamePattern(searchQuery.trim(), caseSensitive, wholeWord, regex),
    [searchQuery, caseSensitive, wholeWord, regex],
  );
  const groups = useMemo(() => {
    if (pattern instanceof SyntaxError) return [];
    const includes = filenameGlobs(include);
    const excludes = filenameGlobs(exclude);
    const filtering = Boolean(searchQuery.trim() || includes.length || excludes.length);
    const roots = repositories
      .map((repository) => ({ repository, path: relativizeToWorkspace(repository, workspaceRoot) }))
      .sort((a, b) => b.path.length - a.path.length);
    const byRepository = new Map<string, RepositoryChangedFile[]>();
    for (const file of (files ?? []).filter((candidate) => {
      const filterPath = relativizeToWorkspace(candidate.path, filterRoot);
      return (
        !isExplorerInternalPath(candidate.path) &&
        (showHidden || !candidate.path.split("/").some((part) => part.startsWith("."))) &&
        (!includes.length || includes.some((glob) => glob.match(filterPath))) &&
        !excludes.some((glob) => glob.match(filterPath)) &&
        (!filtering || !useIgnore || !candidate.git_ignored) &&
        pattern.test(filterPath)
      );
    })) {
      const repository =
        file.repository ??
        roots.find(
          (root) => !root.path || file.path === root.path || file.path.startsWith(`${root.path}/`),
        )?.repository ??
        "";
      const key = repositories.length > 1 ? repository : "";
      const group = byRepository.get(key) ?? [];
      group.push(file);
      byRepository.set(key, group);
    }
    return [...byRepository.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([repository, group]) => {
        const sortedFiles = group.sort(compareChangedFiles(sort));
        const directories = groupDirectories
          ? groupByDirectory(sortedFiles, filterRoot)
          : [{ path: "", files: sortedFiles }];
        return {
          repository,
          files: sortedFiles,
          directories: directories.map((directory) => ({
            ...directory,
            key: JSON.stringify([repository, filterRoot, directory.path]),
          })),
        };
      });
  }, [
    files,
    repositories,
    workspaceRoot,
    showHidden,
    searchQuery,
    pattern,
    useIgnore,
    include,
    exclude,
    filterRoot,
    groupDirectories,
    sort,
  ]);
  const explorerEntries = useMemo(
    () => ({
      entries: groups
        .flatMap((group) => group.directories)
        .filter((directory) => !directory.path || !closedDirectories.has(directory.key))
        .flatMap((directory) => directory.files)
        .filter((file) => file.status !== "deleted")
        .map((file) => ({ path: file.path, directory: false })),
      ...(groupDirectories && {
        collapse: () =>
          setClosedDirectories(
            (previous) =>
              new Set([
                ...previous,
                ...groups.flatMap((group) =>
                  group.directories.flatMap((directory) => (directory.path ? [directory.key] : [])),
                ),
              ]),
          ),
      }),
    }),
    [groups, closedDirectories, groupDirectories],
  );
  useExplorerTree(explorerEntries);
  if (isLoading && !files) {
    return <ContentSkeleton label="Loading files…" rows={3} />;
  }
  if (isError && !files) {
    // Runner not connected. If it went offline after being up (host
    // restarted), guide the user to send a message to reconnect. If the
    // session just hasn't started, it isn't "asleep" — show the empty
    // state rather than alarm the user.
    if (error instanceof RunnerOfflineError) {
      if (runnerWentOffline) return <RunnerAsleepHint />;
      return <p className="px-2 py-1 text-muted-foreground text-sm">No workspace changes yet</p>;
    }
    return (
      <p className="px-2 py-1 text-destructive text-sm">
        Failed to load: {error instanceof Error ? error.message : String(error)}
      </p>
    );
  }
  if (pattern instanceof SyntaxError) {
    return (
      <p role="alert" className="px-2 py-1 text-destructive text-sm">
        Invalid regular expression: {pattern.message}
      </p>
    );
  }
  if (!files || files.length === 0) {
    return <p className="px-2 py-1 text-muted-foreground text-sm">{emptyMessage}</p>;
  }
  const visibleFiles = (files ?? []).filter(
    (file) =>
      !isExplorerInternalPath(file.path) &&
      (showHidden || !file.path.split("/").some((part) => part.startsWith("."))),
  );
  const sorted = groups.flatMap((group) => group.files);
  const hiddenCount = files.length - visibleFiles.length;
  if (visibleFiles.length === 0) {
    return (
      <p className="px-2 py-1 text-muted-foreground text-sm">
        All changes are in hidden files.{" "}
        <TooltipButton
          type="button"
          className="cursor-pointer underline hover:text-foreground"
          onClick={onShowHidden}
        >
          Click to show
        </TooltipButton>
      </p>
    );
  }
  if (sorted.length === 0) {
    return (
      <p className="px-2 py-1 text-muted-foreground text-sm">
        {include.trim() || exclude.trim()
          ? "No changed files match your filters."
          : `No changed files match "${searchQuery.trim()}"`}
      </p>
    );
  }
  return (
    <div className={FILE_RESULT_LIST_CLASS}>
      {hiddenCount > 0 && (
        <p className="px-2 py-1 text-muted-foreground text-sm">
          {hiddenCount} file{hiddenCount === 1 ? "" : "s"} hidden.{" "}
          <TooltipButton
            type="button"
            className="cursor-pointer underline hover:text-foreground"
            onClick={onShowHidden}
          >
            Click to show
          </TooltipButton>
        </p>
      )}
      <TooltipProvider>
        {groups.map((group) => (
          <div
            key={group.repository}
            className={FILE_RESULT_LIST_CLASS}
            role={repositories.length > 1 ? "group" : undefined}
            aria-label={
              repositories.length > 1 ? group.repository || "Outside Git repositories" : undefined
            }
          >
            {repositories.length > 1 && (
              <h3
                className="truncate px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground"
                title={group.repository}
              >
                {group.repository || "Outside Git repositories"}
              </h3>
            )}
            {group.directories.map((directory) => {
              const rows = (
                <ul className={FILE_RESULT_LIST_CLASS}>
                  {directory.files.map((file) => (
                    <FileListItem
                      key={file.path}
                      file={file}
                      capturedPath={capturedPath}
                      isDeleted={file.status === "deleted"}
                      showDirectory={!groupDirectories}
                      onFileSelect={onFileSelect}
                      conversationId={conversationId}
                    />
                  ))}
                </ul>
              );
              if (!directory.path) return <Fragment key={directory.key}>{rows}</Fragment>;
              return (
                <Collapsible
                  key={directory.key}
                  data-folder-group={parentPath(directory.files[0].path)}
                  className={cn("relative", FILE_RESULT_LIST_CLASS)}
                  open={!closedDirectories.has(directory.key)}
                  onOpenChange={(open) => {
                    setClosedDirectories((previous) => {
                      const next = new Set(previous);
                      if (open) next.delete(directory.key);
                      else next.add(directory.key);
                      return next;
                    });
                  }}
                >
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="group w-full justify-start gap-1.5 px-2 font-semibold pointer-coarse:min-h-11"
                      title={directory.path}
                    >
                      <ChevronRightIcon
                        className="size-3 group-data-[state=open]:rotate-90"
                        aria-hidden
                      />
                      <FolderIcon aria-hidden />
                      <span className="truncate">{directory.path}</span>
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="ml-3 border-l border-border pl-1">
                    {rows}
                  </CollapsibleContent>
                </Collapsible>
              );
            })}
          </div>
        ))}
      </TooltipProvider>
    </div>
  );
}
