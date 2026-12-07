import { getNotificationSnapshot, removeNotification } from "@/lib/notifications";
import { useExplorerNotice } from "./useExplorerNotice";
import { createPortal } from "react-dom";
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
  useImperativeHandle,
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
  ReplaceIcon,
  WholeWordIcon,
  ChevronRightIcon,
  FilterIcon,
} from "lucide-react";
import { authenticatedFetch, getCurrentUserId } from "@/lib/identity";
import { useCanEdit } from "@/hooks/usePermissions";
import { Button } from "@/components/ui/button";
import { CloseButton } from "@/components/CloseButton";
import { HeaderActionButton, HeaderDisclosureButton } from "@/components/HeaderActionButton";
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
import { FILE_RESULT_LIST_CLASS, FILE_ROW_CLASS } from "./fileStatusUtils";
import { WorkspaceFileIcon } from "./WorkspaceFileIcon";
import { useWorkspacePaths, type OpenFileOptions } from "./FileViewerContext";
import { cn } from "@/lib/utils";
import { relativizeToWorkspace } from "@/lib/workspacePaths";
import { invalidateLiveWorkspaceComparisons } from "@/lib/workspaceFileEvents";
import "./ContentSearchPanel.css";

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
  limit_reached?: boolean;
  warning: string | null;
  query: string;
  snapshot: SearchInput;
  submittedSignature?: string;
}
// Current routes cap the returned prefix at 500. Older peers may put the cap
// sentence in warning, alone or alongside an independent search warning.
const CONTENT_MATCH_LIMIT = 500;
const legacyCapSentence =
  /(?:^|\s)Showing the first \d+ matches\. Narrow your query for more results\.(?=\s|$)/;
function contentSearchStatus(result?: ContentSearchResult) {
  const warning = result?.warning ?? "";
  const legacyCap = legacyCapSentence.test(warning);
  return {
    capped:
      result?.limit_reached ??
      (legacyCap ||
        (!!result?.truncated && (!warning || result.matches.length === CONTENT_MATCH_LIMIT))),
    warning: legacyCap ? warning.replace(legacyCapSentence, "").trim() : warning,
  };
}

export interface ExplorerSearchActions {
  openReplace: (focus: boolean) => void;
  refresh: () => Promise<void>;
  collapse: () => void;
}
export interface ExplorerSearchField {
  actionsRef: RefObject<ExplorerSearchActions | null>;
  input: Pick<
    SearchInput,
    | "query"
    | "include"
    | "exclude"
    | "useIgnore"
    | "showHidden"
    | "caseSensitive"
    | "regex"
    | "wholeWord"
  >;
  formId: string;
  replaceSlot: HTMLSpanElement | null;
  formSlot: HTMLDivElement | null;
}
interface EmbeddedContentSearch {
  modeControl?: ReactNode;
  sharedField?: ExplorerSearchField;
  active: boolean;
  /** Exact, workspace-relative paths from the unfiltered comparison. */
  changedPaths?: readonly string[] | null;
  comparisonKey?: string;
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
  showHidden: true,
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
export type MatchOptions = Pick<SearchInput, "caseSensitive" | "wholeWord" | "regex">;
export function SearchMatchButtons({
  options,
  onToggle,
}: {
  options: MatchOptions;
  onToggle: (key: keyof MatchOptions) => void;
}) {
  return (
    [
      ["caseSensitive", "Match case", CaseSensitiveIcon],
      ["wholeWord", "Match whole word", WholeWordIcon],
      ["regex", "Use regular expression", RegexIcon],
    ] as const
  ).map(([key, label, Icon]) => (
    <InputGroupButton
      key={key}
      aria-label={label}
      iconFeedback="accent-stroke"
      aria-pressed={options[key]}
      className={fieldAction}
      onClick={() => onToggle(key)}
    >
      <Icon aria-hidden />
    </InputGroupButton>
  ));
}

function normalizedRelativePath(path: string): string | null {
  const parts = path.split("/");
  if (path.startsWith("/") || parts.includes("..") || path.includes("\0")) return null;
  return parts.filter((part) => part && part !== ".").join("/");
}

function pathRelativeToFolder(path: string, folder: string | null): string | null {
  if (folder === null) return null;
  const prefix = folder ? `${folder}/` : "";
  const relative = normalizedRelativePath(path);
  return relative?.startsWith(prefix) && relative.length > prefix.length
    ? relative.slice(prefix.length)
    : null;
}

function pathsInSearchFolder(paths: readonly string[], folder: string | null) {
  const confined = new Set<string>();
  for (const path of paths) {
    const relative = pathRelativeToFolder(path, folder);
    if (relative !== null) confined.add(relative);
  }
  return [...confined].sort();
}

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
  embedded,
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
  embedded?: EmbeddedContentSearch;
}) {
  const workspace = useWorkbenchWorkspace();
  const { root } = useWorkspacePaths();
  const identity = queryIdentity(workspace, conversationId);
  const viewId = useResourceViewId(explicitViewId);
  const uiIdentity = panelFolderKey(identity, viewId);
  const queryClient = useQueryClient();
  const sessionCanEdit = useCanEdit(workspace ? "" : conversationId);
  const canEdit = workspace ? isEditorLevel(workspace.permission_level ?? null) : sessionCanEdit;
  const isEmbedded = embedded !== undefined;
  const active = embedded?.active ?? true;
  const inputField = embedded ? "embedded-content-search-input" : "content-search-input";
  const cachedInput = useQuery<SearchInput>({
    queryKey: [inputField, uiIdentity],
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
  const [savedInput, setInput] = useResourceViewState<SearchInput>(
    identity,
    viewId,
    inputField,
    () => ({
      ...defaults(scope),
      ...cachedInput.data,
    }),
    embedded?.sharedField ? "view" : "resource",
  );
  const sharedInput = embedded?.sharedField?.input;
  const input = useMemo(
    () =>
      sharedInput ? { ...savedInput, ...sharedInput, pinned: false, folder: scope } : savedInput,
    [savedInput, sharedInput, scope],
  );
  const effectiveFolder = input.pinned ? input.folder : scope;
  const workspaceRelativeFolder = normalizedRelativePath(
    relativizeToWorkspace(effectiveFolder, root),
  );
  const changedPaths = embedded?.changedPaths;
  const comparisonKey = embedded?.comparisonKey;
  const scopedChangedPaths = useMemo(
    () =>
      changedPaths == null
        ? changedPaths
        : pathsInSearchFolder(changedPaths, workspaceRelativeFolder),
    [changedPaths, workspaceRelativeFolder],
  );
  const searchScope = useMemo(
    () =>
      isEmbedded
        ? JSON.stringify([
            effectiveFolder,
            comparisonKey,
            scopedChangedPaths === undefined ? "all" : scopedChangedPaths,
          ])
        : undefined,
    [isEmbedded, effectiveFolder, comparisonKey, scopedChangedPaths],
  );
  const scopeToken = useMemo(() => ({ searchScope }), [searchScope]);
  const [replaceExpanded, setReplaceExpanded] = useResourceViewState(
    identity,
    viewId,
    "replaceExpanded",
    replaceOpen,
    embedded?.sharedField ? "view" : "resource",
  );
  const replaceVisible = !embedded || replaceExpanded;
  const [showFilters, setShowFilters] = useState(false);
  const [collapsed, setCollapsed] = useResourceViewState<Set<string>>(
    identity,
    viewId,
    "collapsed-search-results",
    () => new Set(),
  );
  const [previewFor, setPreviewFor] = useState<object | null>(null);
  const showPreview = active && replaceVisible && previewFor === scopeToken;
  const [busy, setBusy] = useState(false);
  const [operationError, setOperationError] = useState("");
  const [operationStatus, setOperationStatus] = useState("");
  const [operationFor, setOperationFor] = useState<object | null>(null);
  const showOperation = !embedded || operationFor === scopeToken;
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
    if (active && focusOnMount.current) {
      focusOnMount.current = false;
      searchInputRef.current?.focus();
    }
  }, [active, searchInputRef]);
  const filtersId = useId();
  const replaceId = useId();
  const currentInput = { ...input, folder: effectiveFolder };
  const lastSubmittedSignature = useRef("");
  const currentInputRef = useRef(currentInput);
  currentInputRef.current = currentInput;
  const signature = searchSignature(currentInput);
  const selectionKey = JSON.stringify([
    identity,
    comparisonKey,
    changedPaths !== undefined,
    signature,
  ]);
  const [selection, setSelection] = useState({
    key: selectionKey,
    defaultChecked: true,
    exceptions: new Set<string>(),
  });
  if (selection.key !== selectionKey)
    setSelection({ key: selectionKey, defaultChecked: true, exceptions: new Set() });
  const isSelected = (match: ContentMatch) =>
    Boolean(match.sha256) && selection.defaultChecked !== selection.exceptions.has(matchId(match));
  const submittedSignature = embedded ? JSON.stringify([searchScope, signature]) : signature;
  const requestToken = useMemo(
    () => ({ active, scope: scopeToken, signature: submittedSignature }),
    [active, scopeToken, submittedSignature],
  );
  const currentRequest = useRef<object | null>(requestToken);
  currentRequest.current = requestToken;
  useEffect(() => {
    currentRequest.current = requestToken;
    return () => {
      if (currentRequest.current === requestToken) currentRequest.current = null;
    };
  }, [requestToken]);
  const requestIsCurrent = () => !isEmbedded || currentRequest.current === requestToken;
  const searchAvailable = scopedChangedPaths !== null;
  const embeddedSearchOwner = isEmbedded
    ? viewId && uiIdentity
      ? uiIdentity
      : filtersId
    : undefined;
  const searchKey = useMemo(
    () => [
      "content-search-result",
      identity,
      effectiveFolder,
      ...(embeddedSearchOwner
        ? ["embedded", embeddedSearchOwner, submittedSignature]
        : viewId
          ? [signature]
          : []),
    ],
    [identity, effectiveFolder, embeddedSearchOwner, signature, submittedSignature, viewId],
  );
  const search = useQuery<ContentSearchResult>({
    queryKey: searchKey,
    placeholderData: !embedded && viewId ? (previous) => previous : undefined,
    enabled: false,
    gcTime: isEmbedded ? undefined : Infinity,
    retry: false,
    queryFn: async () => {
      if (scopedChangedPaths === null)
        throw new Error("Changed files are unavailable for this comparison.");
      const snapshot = { ...(embedded ? currentInput : currentInputRef.current) };
      lastSubmittedSignature.current = embedded ? submittedSignature : searchSignature(snapshot);
      const params = {
        q: snapshot.query,
        case_sensitive: snapshot.caseSensitive,
        regex: snapshot.regex,
        whole_word: snapshot.wholeWord,
        use_ignore: snapshot.useIgnore,
        include: snapshot.include,
        // The runner searches hidden paths. Its exclusion globs also prune dot directories.
        exclude: snapshot.showHidden
          ? snapshot.exclude
          : [snapshot.exclude, ".*"].filter(Boolean).join(","),
        path: snapshot.folder,
      };
      const controllerKey = JSON.stringify(searchKey);
      searchControllers.get(controllerKey)?.abort();
      const controller = new AbortController();
      searchControllers.set(controllerKey, controller);
      const url = `${resourceBase(workspace, conversationId)}/environments/default/content-search`;
      try {
        const body = await readResponse(
          scopedChangedPaths === undefined
            ? await authenticatedFetch(
                `${url}?${new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))}`,
                { signal: controller.signal },
              )
            : await authenticatedFetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...params, changed_paths: scopedChangedPaths }),
                signal: controller.signal,
              }),
        );
        const allowed = scopedChangedPaths === undefined ? null : new Set(scopedChangedPaths);
        if (
          !Array.isArray(body.matches) ||
          (allowed &&
            body.matches.some((match: ContentMatch) => {
              if (typeof match?.path !== "string") return true;
              const relative = pathRelativeToFolder(
                relativizeToWorkspace(match.path, root),
                workspaceRelativeFolder,
              );
              return (
                relative === null ||
                !allowed.has(relative) ||
                (match.relative_path !== undefined && match.relative_path !== relative)
              );
            }))
        )
          throw new Error("Content search is unavailable. The host returned an invalid result.");
        return { ...body, query: snapshot.query, snapshot, submittedSignature };
      } finally {
        if (searchControllers.get(controllerKey) === controller)
          searchControllers.delete(controllerKey);
      }
    },
  });
  const cancelSearch = useCallback(() => {
    searchControllers.get(JSON.stringify(searchKey))?.abort();
    return queryClient.cancelQueries({ queryKey: searchKey, exact: true });
  }, [queryClient, searchKey]);
  async function submitSearch() {
    if (!active || !searchAvailable) return;
    await cancelSearch();
    if (!requestIsCurrent()) return;
    return search.refetch();
  }
  const refetchRef = useRef(submitSearch);
  refetchRef.current = submitSearch;
  useEffect(() => {
    queryClient.setQueryData([inputField, uiIdentity], input);
  }, [inputField, uiIdentity, input, queryClient]);
  const searchResult =
    !embedded || (searchAvailable && search.data?.submittedSignature === submittedSignature)
      ? search.data
      : undefined;
  const result = active ? searchResult : undefined;
  const resultStatus = contentSearchStatus(result);
  const resultsCurrent = Boolean(
    result && searchSignature(result.snapshot) === signature && !search.isFetching,
  );
  const previousSignature = useRef(
    active && searchAvailable && (!embedded || search.data) ? submittedSignature : "",
  );
  useEffect(() => {
    if (!active || !searchAvailable) {
      previousSignature.current = "";
      return;
    }
    if (submittedSignature === previousSignature.current) return;
    const timer = window.setTimeout(() => {
      previousSignature.current = submittedSignature;
      if (
        currentInputRef.current.query.trim() &&
        lastSubmittedSignature.current !== submittedSignature
      )
        void refetchRef.current();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [active, searchAvailable, submittedSignature]);
  useEffect(() => {
    if (!embeddedSearchOwner || !active) return;
    return () => {
      if (lastSubmittedSignature.current === submittedSignature)
        lastSubmittedSignature.current = "";
      void cancelSearch();
    };
  }, [active, cancelSearch, embeddedSearchOwner, submittedSignature]);
  useEffect(() => {
    if (isEmbedded && replaceOpen) setReplaceExpanded(true);
  }, [isEmbedded, replaceOpen, replaceFocusNonce, setReplaceExpanded]);
  useEffect(() => {
    if (active && replaceOpen && autoFocus !== false) {
      const timer = window.setTimeout(() => replacementRef.current?.focus(), 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [active, replaceOpen, replaceFocusNonce, autoFocus]);
  const files = new Map<string, ContentMatch[]>();
  for (const match of result?.matches ?? [])
    files.set(match.path, [...(files.get(match.path) ?? []), match]);

  useImperativeHandle(embedded?.sharedField?.actionsRef, () => ({
    openReplace(focus) {
      setReplaceExpanded(true);
      if (focus) requestAnimationFrame(() => replacementRef.current?.focus());
    },
    async refresh() {
      if (currentInputRef.current.query.trim()) await refetchRef.current();
    },
    collapse() {
      setCollapsed((previous) => new Set([...previous, ...files.keys()]));
      setReplaceExpanded(false);
      setPreviewFor(null);
    },
  }));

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
    if (!canReplace || !replacementInput || !requestIsCurrent()) return;
    setBusy(true);
    setOperationFor(scopeToken);
    setOperationError("");
    setOperationStatus("");
    setOperationErrors([]);
    try {
      const outcome = await requestReplacement("apply", replacementInput, selectedMatches);
      if (outcome.undo_id) setUndo({ id: outcome.undo_id, path: replacementInput.folder });
      if (requestIsCurrent()) {
        setOperationErrors(outcome.errors ?? []);
        const replaced = outcome.matches ?? 0;
        const filesChanged = outcome.applied?.length ?? 0;
        setOperationStatus(
          `Replaced ${replaced} ${replaced === 1 ? "match" : "matches"} in ${filesChanged} ${filesChanged === 1 ? "file" : "files"}.`,
        );
      }
      await queryClient.invalidateQueries({
        queryKey: ["file-content", identity],
      });
      await queryClient.invalidateQueries({
        queryKey: ["workspace-changed-files", identity],
      });
      if (identity) invalidateLiveWorkspaceComparisons(queryClient, identity);
      if (requestIsCurrent()) await search.refetch();
    } catch (error) {
      if (requestIsCurrent())
        setOperationError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  async function undoReplacement() {
    if (!active || !canEdit || !undo || busy || !requestIsCurrent()) return;
    setBusy(true);
    setOperationFor(scopeToken);
    setOperationError("");
    try {
      const outcome = await requestReplacement("undo", { ...currentInput, folder: undo.path }, [], {
        undoId: undo.id,
      });
      if (requestIsCurrent()) {
        setOperationErrors(outcome.errors ?? []);
        const restored = outcome.restored?.length ?? 0;
        setOperationStatus(`Restored ${restored} ${restored === 1 ? "file" : "files"}.`);
      }
      setUndo(outcome.undo_id ? { id: outcome.undo_id, path: undo.path } : null);
      await queryClient.invalidateQueries({
        queryKey: ["file-content", identity],
      });
      await queryClient.invalidateQueries({
        queryKey: ["workspace-changed-files", identity],
      });
      if (identity) invalidateLiveWorkspaceComparisons(queryClient, identity);
      if (!embedded) await search.refetch();
      else if (requestIsCurrent() && searchAvailable && currentInput.query.trim())
        await search.refetch();
    } catch (error) {
      if (requestIsCurrent())
        setOperationError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  const scrollRef = useRef<HTMLDivElement>(null);
  const onScroll = useScrollRestore(
    scrollRef,
    uiIdentity ? `content-search:${uiIdentity}` : null,
    result !== undefined,
    true,
    active,
  );
  const update = <K extends keyof SearchInput>(key: K, value: SearchInput[K]) =>
    setInput((previous) => ({ ...previous, [key]: value }));
  const replaceableMatches = (result?.matches ?? []).filter((match) => match.sha256);
  const selectedMatches = replaceableMatches.filter(isSelected);

  const canReplace =
    active && replaceVisible && canEdit && !busy && resultsCurrent && selectedMatches.length > 0;
  const replacementInput = result && {
    ...result.snapshot,
    replacement: input.replacement,
    preserveCase: input.preserveCase,
  };
  const preview = useQuery<ReplacementResult>({
    queryKey: [
      "content-search-preview",
      uiIdentity,
      ...(isEmbedded ? [searchScope] : []),
      search.dataUpdatedAt,
      replacementInput,
      selectedMatches.map(matchId),
    ],
    queryFn: async ({ signal }) => {
      if (!requestIsCurrent()) return {};
      return requestReplacement("preview", replacementInput!, selectedMatches, { signal });
    },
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
  const noticeScope = `explorer-search:${uiIdentity ?? filtersId}`;
  const searchNoticeId = noticeScope + ":search";
  useEffect(() => {
    const old = getNotificationSnapshot().entries.find((entry) => entry.id === searchNoticeId);
    if (
      old?.type === "warning" &&
      typeof old.title === "string" &&
      old.title.replace(legacyCapSentence, "").trim() === "" &&
      legacyCapSentence.test(old.title)
    )
      removeNotification(searchNoticeId);
  }, [searchNoticeId, result]);
  useExplorerNotice(
    searchNoticeId,
    "warning",
    !active
      ? null
      : !searchAvailable
        ? "Changed files are unavailable for this comparison."
        : search.isError && !search.isFetching
          ? search.error.message
          : resultStatus.warning,
  );
  const replaceError = [
    operationError,
    ...(operationErrors ?? []).map((item) => item.path + ": " + item.error),
  ]
    .filter(Boolean)
    .join("\n");
  useExplorerNotice(
    noticeScope + ":operation",
    replaceError ? "error" : "info",
    active && showOperation ? replaceError || operationStatus : null,
  );
  const previewError =
    preview.error?.message ||
    preview.data?.errors?.map((item) => item.path + ": " + item.error).join("\n");
  useExplorerNotice(
    noticeScope + ":preview",
    "error",
    active && showPreview && (!embedded || resultsCurrent) ? previewError : null,
  );
  const hiddenFilesLabel = input.showHidden ? "Hide hidden files" : "Show hidden files";
  const hiddenFilesControl = (
    <HeaderActionButton
      toolbar
      aria-label={hiddenFilesLabel}
      iconFeedback="accent-stroke"
      aria-pressed={Boolean(input.showHidden)}
      tooltip={hiddenFilesLabel}
      onClick={() => update("showHidden", !input.showHidden)}
    >
      {input.showHidden ? <EyeIcon /> : <EyeOffIcon />}
    </HeaderActionButton>
  );
  const moreActions = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <HeaderActionButton toolbar aria-label="More search actions">
          <EllipsisIcon />
        </HeaderActionButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          onSelect={() => void submitSearch()}
          disabled={!input.query.trim() || search.isFetching || !searchAvailable}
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
  );

  const replaceToggle = (
    <HeaderDisclosureButton
      aria-label={active && replaceVisible ? "Hide replace" : "Show replace"}
      disabled={!active}
      aria-expanded={active && replaceVisible}
      aria-controls={replaceId}
      onClick={() => {
        setReplaceExpanded(!replaceVisible);
        if (replaceVisible) setPreviewFor(null);
      }}
    >
      <ReplaceIcon aria-hidden />
    </HeaderDisclosureButton>
  );
  const sharedField = embedded?.sharedField;
  const searchForm = (
    <form
      id={sharedField?.formId}
      hidden={sharedField && !active}
      className={sharedField ? undefined : "border-b border-border"}
      onSubmit={(event) => {
        event.preventDefault();
        if (input.query.trim()) void submitSearch();
      }}
    >
      <button type="submit" hidden />
      {!sharedField && (
        <div
          className={
            embedded
              ? "embedded-content-search-toolbar min-h-12 items-center gap-1 px-2 py-1"
              : toolbarRow
          }
        >
          {embedded?.modeControl && (
            <div className="embedded-content-search-mode">{embedded.modeControl}</div>
          )}
          <InputGroup
            aria-label="Find"
            className={cn(
              toolbarField,
              embedded
                ? "embedded-content-search-field"
                : "flex-[1_1_11rem] pointer-coarse:basis-60",
            )}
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
              <SearchMatchButtons options={input} onToggle={(key) => update(key, !input[key])} />
            </InputGroupAddon>
          </InputGroup>
          <div
            className={cn(
              "ml-auto flex items-center gap-1",
              embedded && "embedded-content-search-actions",
            )}
          >
            <HeaderDisclosureButton
              aria-label="Filter files"
              active={Boolean(input.include.trim() || input.exclude.trim())}
              aria-expanded={showFilters}
              aria-controls={filtersId}
              onClick={() => setShowFilters((visible) => !visible)}
            >
              <FilterIcon aria-hidden />
            </HeaderDisclosureButton>
            {!embedded && hiddenFilesControl}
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
            {embedded && replaceToggle}
          </div>
        </div>
      )}
      <div
        id={replaceId}
        hidden={!replaceVisible}
        className={
          replaceVisible
            ? sharedField
              ? "explorer-control-header workspace-control-header flex items-center overflow-x-auto px-2"
              : toolbarRow
            : undefined
        }
        data-review-replace-row
      >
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
            onClick={() => setPreviewFor(showPreview ? null : scopeToken)}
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
          {embedded && undo && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={toolbarButton}
              disabled={!canEdit || busy}
              onClick={() => void undoReplacement()}
            >
              Undo replacement
            </Button>
          )}
        </div>
      </div>
      {!canEdit && replaceVisible && (
        <p className="px-2 pb-2 text-xs text-muted-foreground">
          Edit permission is required to replace files.
        </p>
      )}
      {!sharedField && (
        <div id={filtersId} hidden={!showFilters} className="space-y-2 px-2 pb-2 text-xs">
          {embedded && !sharedField && hiddenFilesControl}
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
        </div>
      )}
    </form>
  );
  return (
    <section
      aria-label="Content search"
      data-context-search-region="explorer"
      hidden={!active}
      className={cn(
        "min-h-0 flex-1 flex-col",
        active && "flex",
        embedded && "embedded-content-search min-w-0",
      )}
    >
      {!embedded && (
        <div className="workspace-control-header flex items-center gap-[2px] border-b border-border px-2">
          {locationControls ?? (
            <span className="truncate px-2 text-ui">{effectiveFolder || "Session workspace"}</span>
          )}
          <div className="ml-auto">{moreActions}</div>
        </div>
      )}
      {sharedField?.replaceSlot && createPortal(replaceToggle, sharedField.replaceSlot)}
      {sharedField
        ? sharedField.formSlot && createPortal(searchForm, sharedField.formSlot)
        : searchForm}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-auto p-2"
        aria-busy={search.isFetching || busy}
      >
        {search.isFetching && (
          <div className="flex items-center">
            <OperationStatus className="flex p-2">Searching…</OperationStatus>
            {sharedField && (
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
        )}
        {busy && <OperationStatus className="flex p-2">Preparing changes…</OperationStatus>}
        {searchAvailable && (!input.query.trim() || (!search.isFetched && !search.isFetching)) && (
          <p className="p-2 text-sm text-muted-foreground">
            Type to search file contents, or press Enter.
          </p>
        )}
        {input.query.trim() !== "" && search.isSuccess && result && (
          <div className={FILE_RESULT_LIST_CLASS}>
            <div className={cn(FILE_ROW_CLASS, "text-xs text-muted-foreground")}>
              {replaceVisible ? (
                <Checkbox
                  className="after:inset-0"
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
                    setSelection({
                      key: selectionKey,
                      defaultChecked: checked === true,
                      exceptions: new Set(),
                    });
                  }}
                />
              ) : (
                <span aria-hidden="true" className="size-4 shrink-0" />
              )}
              <p role="status" className="break-words">
                {result.matches.length === 0
                  ? `No matches for “${result.query}”.`
                  : `${resultStatus.capped ? "First " : ""}${result.matches.length} matches in ${files.size} files for “${result.query}”.`}
              </p>
            </div>
            {[...files].map(([path, matches]) => (
              <div key={path} className={FILE_RESULT_LIST_CLASS}>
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
                  className={cn(FILE_ROW_CLASS, "cursor-pointer text-left text-ui hover:bg-muted")}
                >
                  <WorkspaceFileIcon path={path} />
                  <span className="min-w-0 truncate [direction:rtl]">
                    <bdi>{path}</bdi>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">({matches.length})</span>
                  {collapsed.has(path) ? (
                    <ChevronRightIcon className="size-3 shrink-0" />
                  ) : (
                    <ChevronDownIcon className="size-3 shrink-0" />
                  )}
                </TooltipButton>
                {!collapsed.has(path) &&
                  matches.map((match) => {
                    const change = previews.get(matchId(match));
                    return (
                      <div key={matchId(match)} className={cn(FILE_ROW_CLASS, "hover:bg-muted")}>
                        {replaceVisible ? (
                          <Checkbox
                            className="after:inset-0"
                            aria-label={`Select ${path} line ${match.line} column ${match.column}`}
                            checked={isSelected(match)}
                            disabled={!match.sha256 || busy}
                            onCheckedChange={(checked) => {
                              setSelection((previous) => {
                                const exceptions = new Set(previous.exceptions);
                                if ((checked === true) === previous.defaultChecked)
                                  exceptions.delete(matchId(match));
                                else exceptions.add(matchId(match));
                                return { ...previous, exceptions };
                              });
                            }}
                          />
                        ) : (
                          <span aria-hidden="true" className="size-4 shrink-0" />
                        )}
                        <TooltipButton
                          type="button"
                          aria-label={`Open ${path} at line ${match.line}`}
                          onClick={() =>
                            onFileSelect(path, {
                              line: match.line,
                              column: match.column,
                            })
                          }
                          className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 rounded text-left font-mono text-xs focus-visible:outline focus-visible:outline-ring"
                        >
                          <span
                            className="shrink-0 text-right text-muted-foreground"
                            style={{
                              minWidth: `${String(matches.at(-1)?.line ?? match.line).length}ch`,
                            }}
                          >
                            {match.line}
                          </span>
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
          </div>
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
