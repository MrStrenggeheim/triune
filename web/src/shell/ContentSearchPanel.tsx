import { useScrollRestore } from "./useScrollRestore";
import { panelFolderKey, useResourceViewId, useResourceViewState } from "@/lib/panelFolder";
import { TooltipButton } from "@/components/ui/tooltip";
import { isEditorLevel } from "@/lib/permissionsApi";
import { useWorkbenchWorkspace, queryIdentity, resourceBase } from "@/lib/workbenchWorkspace";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CaseSensitiveIcon,
  CaseUpperIcon,
  ChevronDownIcon,
  EllipsisIcon,
  EyeIcon,
  EyeOffIcon,
  RegexIcon,
  WholeWordIcon,
  ChevronRightIcon,
  FileIcon,
  FilterIcon,
} from "lucide-react";
import { authenticatedFetch, getCurrentUserId } from "@/lib/identity";
import { useCanEdit } from "@/hooks/usePermissions";
import { Button } from "@/components/ui/button";
import { CloseButton } from "@/components/CloseButton";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { OperationStatus } from "@/components/ui/loading";
import type { OpenFileOptions } from "./FileViewerContext";
import { cn } from "@/lib/utils";
import { invalidateLiveWorkspaceComparisons } from "@/lib/workspaceFileEvents";

interface ContentMatch {
  id?: string;
  path: string;
  relative_path?: string;
  line: number;
  column: number;
  text: string;
  match_start: number;
  match_end: number;
  start_byte?: number;
  end_byte?: number;
  sha256?: string | null;
}
interface SearchInput {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  useIgnore: boolean;
  showHidden: boolean;
  include: string;
  exclude: string;
  folder: string;
  pinned: boolean;
  replacement: string;
  preserveCase: boolean;
}
interface ContentSearchResult {
  matches: ContentMatch[];
  truncated: boolean;
  warning: string | null;
  query: string;
  snapshot: SearchInput;
}
interface ReplacementResult {
  previews?: {
    id: string;
    path: string;
    line: number;
    before: string;
    after: string;
  }[];
  errors?: { path: string; error: string }[];
  applied?: string[];
  restored?: string[];
  undo_id?: string | null;
  matches?: number;
}
const searchControllers = new Map<string, AbortController>();
const matchId = (match: ContentMatch) => match.id ?? `${match.path}:${match.line}:${match.column}`;
const searchSignature = (input: SearchInput) =>
  JSON.stringify([
    input.query,
    input.caseSensitive,
    input.regex,
    input.wholeWord,
    input.useIgnore,
    input.showHidden === true,
    input.include,
    input.exclude,
    input.folder,
  ]);
const defaults = (scope: string): SearchInput => ({
  query: "",
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  useIgnore: true,
  showHidden: false,
  include: "",
  exclude: "",
  folder: scope,
  pinned: false,
  replacement: "",
  preserveCase: false,
});

const toolbarRow =
  "flex min-h-[var(--workbench-header-height,48px)] flex-wrap items-center gap-1 px-2 py-0.5";
const toolbarButton = "rounded-lg pointer-coarse:min-h-11 pointer-coarse:min-w-11";
const toolbarField =
  "[--input-group-radius:var(--radius-lg)] [--input-group-action-inset:2px] [&>input]:py-0 pointer-coarse:flex-wrap pointer-coarse:[&>input]:min-h-11 pointer-coarse:[&>input]:basis-12";
const fieldAction = "size-[22px] text-muted-foreground";
const clearAction =
  "size-[22px] text-muted-foreground/75 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring";

async function readResponse(response: Response) {
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.error || !body) {
    throw new Error(
      (typeof body?.error === "string" ? body.error : body?.error?.message) ||
        (typeof body?.detail === "string" ? body.detail : null) ||
        "Content search is unavailable. Check that the host is online and up to date.",
    );
  }
  return body;
}

function ContentSearchPanelContent({
  viewId: explicitViewId,
  locationControls,
  initialQuery,
  autoFocus,
  conversationId,
  onFileSelect,
  inputRef,
  scope = "",
  replaceOpen = false,
  replaceFocusNonce = 0,
}: {
  viewId?: string;
  locationControls?: ReactNode;
  initialQuery?: string;
  autoFocus?: boolean;
  conversationId: string;
  onFileSelect: (path: string, options?: OpenFileOptions) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  scope?: string;
  replaceOpen?: boolean;
  replaceFocusNonce?: number;
}) {
  const workspace = useWorkbenchWorkspace();
  const identity = queryIdentity(workspace, conversationId);
  const viewId = useResourceViewId(explicitViewId);
  const uiIdentity = panelFolderKey(identity, viewId);
  const queryClient = useQueryClient();
  const sessionCanEdit = useCanEdit(workspace ? "" : conversationId);
  const canEdit = workspace ? isEditorLevel(workspace.permission_level ?? null) : sessionCanEdit;
  const cachedInput = useQuery<SearchInput>({
    queryKey: ["content-search-input", uiIdentity],
    initialData: () => ({
      ...defaults(scope),
      query: initialQuery ?? "",
    }),
    queryFn: () => ({
      ...defaults(scope),
      query: initialQuery ?? "",
    }),
    enabled: false,
    gcTime: Infinity,
  });
  const [input, setInput] = useResourceViewState<SearchInput>(
    identity,
    viewId,
    "content-search-input",
    () => ({ ...defaults(scope), ...cachedInput.data }),
  );
  const effectiveFolder = input.pinned ? input.folder : scope;
  const [showFilters, setShowFilters] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useResourceViewState<Set<string>>(
    identity,
    viewId,
    "collapsed-search-results",
    () => new Set(),
  );
  const [showPreview, setShowPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [operationError, setOperationError] = useState("");
  const [operationStatus, setOperationStatus] = useState("");
  const undoKey = ["content-search-undo", uiIdentity, getCurrentUserId() ?? "local"];
  const undoState = useQuery<{ id: string; path: string } | null>({
    queryKey: undoKey,
    initialData: null,
    queryFn: () => null,
    enabled: false,
    gcTime: Infinity,
  });
  const undo = undoState.data ?? null;
  const setUndo = (value: { id: string; path: string } | null) =>
    queryClient.setQueryData(undoKey, value);
  const [operationErrors, setOperationErrors] = useState<ReplacementResult["errors"]>([]);
  const replacementRef = useRef<HTMLInputElement>(null);
  const ownInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = inputRef ?? ownInputRef;
  const focusOnMount = useRef(autoFocus === true);
  useEffect(() => {
    if (focusOnMount.current) {
      focusOnMount.current = false;
      searchInputRef.current?.focus();
    }
  }, [searchInputRef]);
  const filtersId = useId();
  const currentInput = { ...input, folder: effectiveFolder };
  const lastSubmittedSignature = useRef("");
  const currentInputRef = useRef(currentInput);
  currentInputRef.current = currentInput;
  const signature = searchSignature(currentInput);
  const searchKey = useMemo(
    () => ["content-search-result", identity, effectiveFolder, ...(viewId ? [signature] : [])],
    [identity, effectiveFolder, signature, viewId],
  );
  const search = useQuery<ContentSearchResult>({
    queryKey: searchKey,
    placeholderData: viewId ? (previous) => previous : undefined,
    enabled: false,
    gcTime: Infinity,
    retry: false,
    queryFn: async () => {
      const snapshot = { ...currentInputRef.current };
      lastSubmittedSignature.current = searchSignature(snapshot);
      const params = new URLSearchParams({
        q: snapshot.query,
        case_sensitive: String(snapshot.caseSensitive),
        regex: String(snapshot.regex),
        whole_word: String(snapshot.wholeWord),
        use_ignore: String(snapshot.useIgnore),
        include: snapshot.include,
        // The runner searches hidden paths. Its exclusion globs also prune dot directories.
        exclude: snapshot.showHidden
          ? snapshot.exclude
          : [snapshot.exclude, ".*"].filter(Boolean).join(","),
        path: snapshot.folder,
      });
      const controllerKey = JSON.stringify(searchKey);
      searchControllers.get(controllerKey)?.abort();
      const controller = new AbortController();
      searchControllers.set(controllerKey, controller);
      const body = await readResponse(
        await authenticatedFetch(
          `${resourceBase(workspace, conversationId)}/environments/default/content-search?${params}`,
          { signal: controller.signal },
        ),
      );
      if (!Array.isArray(body.matches))
        throw new Error("Content search is unavailable. The host returned an invalid result.");
      if (searchControllers.get(controllerKey) === controller)
        searchControllers.delete(controllerKey);
      return { ...body, query: snapshot.query, snapshot };
    },
  });
  const cancelSearch = useCallback(() => {
    searchControllers.get(JSON.stringify(searchKey))?.abort();
    return queryClient.cancelQueries({ queryKey: searchKey, exact: true });
  }, [queryClient, searchKey]);
  async function submitSearch() {
    await cancelSearch();
    return search.refetch();
  }
  const refetchRef = useRef(submitSearch);
  refetchRef.current = submitSearch;
  useEffect(() => {
    queryClient.setQueryData(["content-search-input", uiIdentity], input);
  }, [uiIdentity, input, queryClient]);
  const resultsCurrent = Boolean(
    search.data && searchSignature(search.data.snapshot) === signature && !search.isFetching,
  );
  const previousSignature = useRef(signature);
  useEffect(() => {
    if (signature === previousSignature.current) return;
    previousSignature.current = signature;
    const timer = window.setTimeout(() => {
      if (currentInputRef.current.query.trim() && lastSubmittedSignature.current !== signature)
        void refetchRef.current();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [signature]);
  useEffect(() => {
    setSelected(new Set((search.data?.matches ?? []).filter((match) => match.sha256).map(matchId)));
  }, [search.data]);
  useEffect(() => {
    if (replaceOpen && autoFocus !== false) {
      const timer = window.setTimeout(() => replacementRef.current?.focus(), 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [replaceOpen, replaceFocusNonce, autoFocus]);
  const files = new Map<string, ContentMatch[]>();
  for (const match of search.data?.matches ?? [])
    files.set(match.path, [...(files.get(match.path) ?? []), match]);

  const requestReplacement = useCallback(
    async (
      action: "preview" | "apply" | "undo",
      snapshot: SearchInput,
      matches: ContentMatch[],
      options: { undoId?: string; signal?: AbortSignal } = {},
    ) => {
      return readResponse(
        await authenticatedFetch(
          `${resourceBase(workspace, conversationId)}/environments/default/content-replace`,
          {
            method: "POST",
            signal: options.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action,
              path: snapshot.folder,
              query: snapshot.query,
              regex: snapshot.regex,
              case_sensitive: snapshot.caseSensitive,
              replacement: snapshot.replacement,
              preserve_case: snapshot.preserveCase,
              matches,
              undo_id: options.undoId,
            }),
          },
        ),
      ) as Promise<ReplacementResult>;
    },
    [conversationId, workspace],
  );
  async function apply() {
    if (!canReplace || !replacementInput) return;
    setBusy(true);
    setOperationError("");
    setOperationStatus("");
    setOperationErrors([]);
    try {
      const result = await requestReplacement("apply", replacementInput, selectedMatches);
      setOperationErrors(result.errors ?? []);
      const replaced = result.matches ?? 0;
      const filesChanged = result.applied?.length ?? 0;
      setOperationStatus(
        `Replaced ${replaced} ${replaced === 1 ? "match" : "matches"} in ${filesChanged} ${filesChanged === 1 ? "file" : "files"}.`,
      );
      if (result.undo_id) setUndo({ id: result.undo_id, path: replacementInput.folder });
      await queryClient.invalidateQueries({
        queryKey: ["file-content", identity],
      });
      await queryClient.invalidateQueries({
        queryKey: ["workspace-changed-files", identity],
      });
      if (identity) invalidateLiveWorkspaceComparisons(queryClient, identity);
      await search.refetch();
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  async function undoReplacement() {
    if (!canEdit || !undo || busy) return;
    setBusy(true);
    setOperationError("");
    try {
      const result = await requestReplacement("undo", { ...currentInput, folder: undo.path }, [], {
        undoId: undo.id,
      });
      setOperationErrors(result.errors ?? []);
      const restored = result.restored?.length ?? 0;
      setOperationStatus(`Restored ${restored} ${restored === 1 ? "file" : "files"}.`);
      setUndo(result.undo_id ? { id: result.undo_id, path: undo.path } : null);
      await queryClient.invalidateQueries({
        queryKey: ["file-content", identity],
      });
      await queryClient.invalidateQueries({
        queryKey: ["workspace-changed-files", identity],
      });
      if (identity) invalidateLiveWorkspaceComparisons(queryClient, identity);
      await search.refetch();
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  const scrollRef = useRef<HTMLDivElement>(null);
  const onScroll = useScrollRestore(
    scrollRef,
    uiIdentity ? `content-search:${uiIdentity}` : null,
    search.data !== undefined,
  );
  const update = <K extends keyof SearchInput>(key: K, value: SearchInput[K]) =>
    setInput((previous) => ({ ...previous, [key]: value }));
  const replaceableMatches = (search.data?.matches ?? []).filter((match) => match.sha256);
  const selectedMatches = replaceableMatches.filter((match) => selected.has(matchId(match)));

  const canReplace = canEdit && !busy && resultsCurrent && selectedMatches.length > 0;
  const replacementInput = search.data && {
    ...search.data.snapshot,
    replacement: input.replacement,
    preserveCase: input.preserveCase,
  };
  const preview = useQuery({
    queryKey: [
      "content-search-preview",
      uiIdentity,
      search.dataUpdatedAt,
      replacementInput,
      selectedMatches.map(matchId),
    ],
    queryFn: ({ signal }) =>
      requestReplacement("preview", replacementInput!, selectedMatches, { signal }),
    enabled: Boolean(showPreview && canReplace && replacementInput),
    gcTime: 0,
    retry: false,
  });
  const previews = new Map(
    (showPreview && resultsCurrent ? preview.data?.previews : undefined)?.map((entry) => [
      entry.id,
      entry,
    ]),
  );
  const hiddenFilesLabel = input.showHidden ? "Hide hidden files" : "Show hidden files";

  return (
    <section
      aria-label="Content search"
      data-context-search-region="explorer"
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="workspace-control-header flex items-center gap-[2px] border-b border-border px-2">
        {locationControls ?? (
          <span className="truncate px-2 text-ui">{effectiveFolder || "Session workspace"}</span>
        )}
        <div className="ml-auto">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <HeaderActionButton toolbar aria-label="More search actions">
                <EllipsisIcon />
              </HeaderActionButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onSelect={() => void submitSearch()}
                disabled={!input.query.trim() || search.isFetching}
              >
                Refresh results
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => void undoReplacement()}
                disabled={!canEdit || !undo || busy}
              >
                Undo replacement
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <form
        className="border-b border-border"
        onSubmit={(event) => {
          event.preventDefault();
          if (input.query.trim()) void submitSearch();
        }}
      >
        <button type="submit" hidden />
        <div className={toolbarRow}>
          <InputGroup
            aria-label="Find"
            className={cn(toolbarField, "flex-[1_1_11rem] pointer-coarse:basis-60")}
          >
            <InputGroupInput
              ref={searchInputRef}
              aria-label="Search file contents"
              placeholder="Search"
              type="search"
              maxLength={4096}
              value={input.query}
              onChange={(event) => update("query", event.target.value)}
            />
            <InputGroupAddon align="inline-end" actions aria-label="Search options">
              {input.query && (
                <CloseButton
                  placement="input"
                  aria-label="Clear search"
                  tooltip="Clear search"
                  className={clearAction}
                  onClick={() => {
                    lastSubmittedSignature.current = "";
                    update("query", "");
                    void cancelSearch();
                    searchInputRef.current?.focus();
                  }}
                />
              )}
              {(
                [
                  ["caseSensitive", "Match case", CaseSensitiveIcon],
                  ["wholeWord", "Match whole word", WholeWordIcon],
                  ["regex", "Use regular expression", RegexIcon],
                ] as const
              ).map(([key, label, Icon]) => (
                <InputGroupButton
                  key={key}
                  aria-label={label}
                  aria-pressed={input[key]}
                  className={fieldAction}
                  onClick={() => update(key, !input[key])}
                >
                  <Icon aria-hidden />
                </InputGroupButton>
              ))}
            </InputGroupAddon>
          </InputGroup>
          <div className="ml-auto flex items-center gap-1">
            <HeaderActionButton
              toolbar
              aria-label="Filter files"
              aria-expanded={showFilters}
              aria-controls={filtersId}
              onClick={() => setShowFilters((visible) => !visible)}
            >
              <FilterIcon />
            </HeaderActionButton>
            <HeaderActionButton
              toolbar
              aria-label={hiddenFilesLabel}
              aria-pressed={Boolean(input.showHidden)}
              tooltip={hiddenFilesLabel}
              onClick={() => update("showHidden", !input.showHidden)}
            >
              {input.showHidden ? <EyeOffIcon /> : <EyeIcon />}
            </HeaderActionButton>
            {search.isFetching && (
              <CloseButton
                toolbar
                aria-label="Cancel search"
                tooltip="Cancel search"
                onClick={() => {
                  void cancelSearch();
                  searchInputRef.current?.focus();
                }}
              />
            )}
          </div>
        </div>
        <div className={toolbarRow} data-review-replace-row>
          <InputGroup
            aria-label="Replace"
            className={cn(toolbarField, "flex-[1_1_8rem] pointer-coarse:basis-40")}
          >
            <InputGroupInput
              ref={replacementRef}
              aria-label="Replace with"
              placeholder="Replace with"
              value={input.replacement}
              maxLength={65536}
              onChange={(event) => update("replacement", event.target.value)}
              disabled={!canEdit || busy}
            />
            <InputGroupAddon align="inline-end" actions aria-label="Replacement options">
              {input.replacement && (
                <CloseButton
                  placement="input"
                  aria-label="Clear replacement"
                  tooltip="Clear replacement"
                  className={clearAction}
                  disabled={!canEdit || busy}
                  onClick={() => {
                    update("replacement", "");
                    replacementRef.current?.focus();
                  }}
                />
              )}
              <InputGroupButton
                aria-pressed={input.preserveCase}
                aria-label="Preserve case"
                className={fieldAction}
                disabled={!canEdit || busy}
                onClick={() => update("preserveCase", !input.preserveCase)}
              >
                <CaseUpperIcon aria-hidden />
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
          <div className="ml-auto flex items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn(
                toolbarButton,
                "aria-pressed:border-[var(--workspace-control-active-border)] aria-pressed:bg-[var(--workspace-control-active)] dark:aria-pressed:border-[var(--workspace-control-active-border)] dark:aria-pressed:bg-[var(--workspace-control-active)]",
              )}
              disabled={!showPreview && !canReplace}
              aria-pressed={showPreview}
              onClick={() => setShowPreview((visible) => !visible)}
            >
              Preview
            </Button>
            <Button
              type="button"
              size="sm"
              className={toolbarButton}
              disabled={!canReplace}
              tooltip={`Replace ${selectedMatches.length} selected ${selectedMatches.length === 1 ? "match" : "matches"}`}
              onClick={() => void apply()}
            >
              Replace
            </Button>
          </div>
        </div>
        {!canEdit && (
          <p className="px-2 pb-2 text-xs text-muted-foreground">
            Edit permission is required to replace files.
          </p>
        )}
        <div id={filtersId} hidden={!showFilters} className="space-y-2 px-2 pb-2 text-xs">
          <label className="block space-y-1">
            <span>Include</span>
            <Input
              placeholder="e.g. src/**, *.{ts,tsx}"
              maxLength={4096}
              value={input.include}
              onChange={(event) => update("include", event.target.value)}
            />
          </label>
          <label className="block space-y-1">
            <span>Exclude</span>
            <Input
              placeholder="e.g. **/tests/**, *.min.js"
              maxLength={4096}
              value={input.exclude}
              onChange={(event) => update("exclude", event.target.value)}
            />
          </label>
          <label className="block space-y-1">
            <span>Search folder</span>
            <Input
              placeholder="Session workspace"
              value={effectiveFolder}
              onChange={(event) =>
                setInput((previous) => ({
                  ...previous,
                  folder: event.target.value,
                  pinned: true,
                }))
              }
            />
          </label>
          <label className="flex items-center gap-1.5">
            <Checkbox
              checked={input.pinned}
              onCheckedChange={(checked) =>
                setInput((previous) => ({
                  ...previous,
                  pinned: checked === true,
                  folder: effectiveFolder,
                }))
              }
            />
            Pin search folder
          </label>
          <label className="flex items-center gap-1.5">
            <Checkbox
              checked={input.useIgnore}
              onCheckedChange={(checked) => update("useIgnore", checked === true)}
            />
            Use ignore files
          </label>
          <p className="text-muted-foreground">Comma-separated globs. Exclude takes precedence.</p>
        </div>
      </form>
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-auto p-2"
        aria-busy={search.isFetching || busy}
      >
        {search.isFetching && <OperationStatus className="flex p-2">Searching…</OperationStatus>}
        {busy && <OperationStatus className="flex p-2">Preparing changes…</OperationStatus>}
        {search.isError && !search.isFetching && (
          <p role="alert" className="p-2 text-sm text-destructive">
            {search.error.message}
          </p>
        )}
        {operationError && (
          <p role="alert" className="p-2 text-sm text-destructive">
            {operationError}
          </p>
        )}
        {operationStatus && (
          <p role="status" className="p-2 text-sm">
            {operationStatus}
          </p>
        )}
        {operationErrors?.map((error) => (
          <p key={error.path} role="alert" className="break-words p-2 text-xs text-destructive">
            {error.path}: {error.error}
          </p>
        ))}
        {showPreview && preview.isError && (
          <p role="alert" className="p-2 text-sm text-destructive">
            {preview.error.message}
          </p>
        )}
        {showPreview &&
          preview.data?.errors?.map((error) => (
            <p key={error.path} role="alert" className="break-words p-2 text-xs text-destructive">
              {error.path}: {error.error}
            </p>
          ))}
        {(!input.query.trim() || (!search.isFetched && !search.isFetching)) && (
          <p className="p-2 text-sm text-muted-foreground">
            Type to search file contents, or press Enter.
          </p>
        )}
        {input.query.trim() !== "" && search.isSuccess && (
          <>
            <div className="flex items-center gap-2 p-2 text-xs text-muted-foreground">
              <Checkbox
                aria-label="Select all matches"
                checked={
                  selectedMatches.length === 0
                    ? false
                    : selectedMatches.length === replaceableMatches.length
                      ? true
                      : "indeterminate"
                }
                disabled={busy || !replaceableMatches.length}
                onCheckedChange={(checked) => {
                  setSelected(
                    checked === true ? new Set(replaceableMatches.map(matchId)) : new Set(),
                  );
                }}
              />
              <p role="status" className="break-words">
                {search.data.matches.length === 0
                  ? `No matches for “${search.data.query}”.`
                  : `${search.data.matches.length} matches in ${files.size} files for “${search.data.query}”.`}
              </p>
            </div>
            {(search.data.truncated || search.data.warning) && (
              <p role="status" className="p-2 text-xs text-muted-foreground">
                {search.data.warning ||
                  `Showing the first ${search.data.matches.length} matches. Narrow your query for more results.`}
              </p>
            )}
            {[...files].map(([path, matches]) => (
              <div key={path} className="mb-2">
                <div className="flex items-center gap-1 px-1.5">
                  <TooltipButton
                    type="button"
                    aria-label={`${collapsed.has(path) ? "Expand" : "Collapse"} ${path}`}
                    aria-expanded={!collapsed.has(path)}
                    onClick={() =>
                      setCollapsed((previous) => {
                        const next = new Set(previous);
                        if (next.has(path)) next.delete(path);
                        else next.add(path);
                        return next;
                      })
                    }
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left text-xs font-semibold"
                  >
                    {collapsed.has(path) ? (
                      <ChevronRightIcon className="size-3 shrink-0" />
                    ) : (
                      <ChevronDownIcon className="size-3 shrink-0" />
                    )}
                    <FileIcon className="size-4 shrink-0" />
                    <span className="truncate">{path}</span>
                    <span className="text-muted-foreground">({matches.length})</span>
                  </TooltipButton>
                </div>
                {!collapsed.has(path) &&
                  matches.map((match) => {
                    const change = previews.get(matchId(match));
                    return (
                      <div key={matchId(match)} className="flex items-center">
                        <Checkbox
                          aria-label={`Select ${path} line ${match.line} column ${match.column}`}
                          checked={selected.has(matchId(match))}
                          disabled={!match.sha256 || busy}
                          onCheckedChange={(checked) => {
                            setSelected((previous) => {
                              const next = new Set(previous);
                              if (checked === true) next.add(matchId(match));
                              else next.delete(matchId(match));
                              return next;
                            });
                          }}
                        />
                        <TooltipButton
                          type="button"
                          aria-label={`Open ${path} at line ${match.line}`}
                          onClick={() =>
                            onFileSelect(path, {
                              line: match.line,
                              column: match.column,
                            })
                          }
                          className="flex min-w-0 flex-1 cursor-pointer gap-2 rounded px-2 py-1 pl-6 text-left font-mono text-xs hover:bg-muted focus-visible:outline focus-visible:outline-ring"
                        >
                          <span className="shrink-0 text-muted-foreground">{match.line}</span>
                          <span
                            className={cn(
                              "min-w-0",
                              change
                                ? "whitespace-pre-wrap break-words"
                                : "truncate whitespace-pre",
                            )}
                          >
                            {match.text.slice(0, match.match_start)}
                            {change ? (
                              <>
                                <del className="inline-block max-w-full break-words bg-destructive/15 text-foreground">
                                  {change.before}
                                </del>
                                {change.after && (
                                  <ins className="ms-0.5 inline-block max-w-full break-words bg-success/20 text-foreground underline decoration-success underline-offset-2">
                                    {change.after}
                                  </ins>
                                )}
                              </>
                            ) : (
                              <mark className="bg-[var(--workspace-selected)] text-foreground">
                                {match.text.slice(match.match_start, match.match_end)}
                              </mark>
                            )}
                            {match.text.slice(match.match_end)}
                          </span>
                        </TooltipButton>
                      </div>
                    );
                  })}
              </div>
            ))}
          </>
        )}
      </div>
    </section>
  );
}

export function ContentSearchPanel(props: Parameters<typeof ContentSearchPanelContent>[0]) {
  const workspace = useWorkbenchWorkspace();
  const viewId = useResourceViewId(props.viewId);
  return (
    <ContentSearchPanelContent
      key={panelFolderKey(queryIdentity(workspace, props.conversationId), viewId)}
      {...props}
    />
  );
}
