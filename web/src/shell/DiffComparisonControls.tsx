// Modified for Triune.
import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { skipToken, useQuery } from "@tanstack/react-query";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FileDiffIcon,
  GitCompareIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  MessageSquareIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Input } from "@/components/ui/input";
import { ContentSkeleton } from "@/components/ui/loading";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";
import { useIsCoarsePointer } from "@/hooks/useIsCoarsePointer";
import { usePollingInterval } from "@/hooks/usePollingInterval";
import { useAgentTurnChoices } from "@/hooks/useWorkspaceComparisons";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse } from "@/lib/sessionsApi";
import { isTempConvId } from "@/lib/tempConversationId";
import { cn } from "@/lib/utils";
import { resourceBase } from "@/lib/workbenchWorkspace";
import {
  DEFAULT_WORKSPACE_COMPARISON,
  LATEST_COMMIT_REF,
  type ComparisonCommit,
  type ComparisonTurn,
  type WorkspaceComparison,
} from "@/lib/workspaceComparison";

export type DiffComparison = WorkspaceComparison;
export const DEFAULT_DIFF_COMPARISON = DEFAULT_WORKSPACE_COMPARISON;
export const REPOSITORY_COMPARISON_HINT =
  "Select a repository root as the panel folder to compare commits.";
export const CHAT_COVERAGE_HINT =
  "Only captured tool mutations are included. Shell effects, external edits and uncaptured content are unknown. Recent turns are bounded.";
const EMPTY_TURNS: ComparisonTurn[] = [];
const latestCommitLabel = "Latest commit";

const groups = {
  Git: { label: "Git", Icon: GitCompareIcon, detail: "Uncommitted changes" },
  Chat: { label: "Chat", Icon: MessageSquareIcon, detail: "Edits from the last 20 turns" },
};
const gitActions = [
  ["since", "Since…", HistoryIcon],
  ["commit", "Single commit…", GitCommitHorizontalIcon],
  ["range", "Compare two commits…", GitCompareIcon],
] as const;
type ComparisonGroup = keyof typeof groups;

const menuWidth = "w-[330px] max-w-[calc(100vw-1.5rem)]";

interface CommitChoice extends ComparisonCommit {
  timestamp: number;
}

type RevisionComparison = Extract<DiffComparison["source"], "since" | "commit" | "range">;

const commitDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function useCommitChoices(url: string | undefined, enabled: boolean) {
  const refetchInterval = usePollingInterval({ active: enabled, intervalMs: 5_000 });
  return useQuery<CommitChoice[]>({
    queryKey: ["workspace-commit-choices", url],
    queryFn: url
      ? async ({ signal }) => {
          const response = await authenticatedFetch(url, { signal });
          if (!response.ok) throw await apiErrorFromResponse(response);
          const payload: { object: "list"; data: CommitChoice[] } = await response.json();
          return payload.data;
        }
      : skipToken,
    enabled,
    staleTime: 5_000,
    refetchInterval,
    retry: false,
  });
}

export function DiffComparisonControls({
  value,
  onChange,
  repositoryRoot = false,
  targetCommit,
  turnResult,
  compact = false,
  sessionId,
  gitSessionId = sessionId,
  workspaceId,
  scopePath = "",
  trailingAction,
}: {
  value: DiffComparison;
  onChange: (value: DiffComparison) => void;
  repositoryRoot?: boolean;
  targetCommit?: ComparisonCommit;
  turnResult?: { turns?: ComparisonTurn[]; turn_id?: string; requested_turn_id?: string };
  compact?: boolean;
  sessionId?: string;
  gitSessionId?: string;
  workspaceId?: string;
  scopePath?: string;
  trailingAction?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [flyout, setFlyout] = useState<ComparisonGroup | null>(null);
  const [revisionEditor, setRevisionEditor] = useState<{
    url: string;
    source: RevisionComparison;
  }>();
  const mobileViewport = useIsMobileViewport();
  const coarsePointer = useIsCoarsePointer();
  const mobile = mobileViewport || coarsePointer;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const returnToRow = useRef<string>(null);
  const commitUrl =
    repositoryRoot && (workspaceId || (gitSessionId && !isTempConvId(gitSessionId)))
      ? `${resourceBase(workspaceId, gitSessionId)}/environments/default/git?${new URLSearchParams({
          operation: "commits",
          path: scopePath,
        })}`
      : undefined;
  const activeEditor = revisionEditor?.url === commitUrl ? revisionEditor : undefined;
  useEffect(() => {
    if (!activeEditor) setRevisionEditor(undefined);
  }, [activeEditor]);
  const choices = useCommitChoices(commitUrl, !!activeEditor);
  const group: ComparisonGroup =
    value.source === "last-turn" || value.source === "agent" ? "Chat" : "Git";
  // Finder's top-level rows apply defaults, even when a specific revision or turn is active.
  const selectedMode = compact && value.source !== "git" && value.source !== "agent" ? null : group;
  const Icon = groups[group].Icon;
  const selectedId =
    value.turnId && turnResult?.requested_turn_id === value.turnId
      ? (turnResult.turn_id ?? value.turnId)
      : value.turnId;
  const identifiesSelection = (turn: ComparisonTurn) =>
    turn.id === selectedId || turn.initiating_message?.item_id === selectedId;
  const resultSelection = value.turnId && turnResult?.turns?.find(identifiesSelection);
  const prompts = useAgentTurnChoices(
    sessionId,
    scopePath,
    flyout === "Chat" || (value.source === "last-turn" && !!value.turnId && !resultSelection),
  );
  const turns = prompts.data?.turns ?? turnResult?.turns ?? EMPTY_TURNS;
  const selectedTurn =
    resultSelection || (value.turnId ? turns.find(identifiesSelection) : undefined);
  const label = {
    git: "Uncommitted",
    since: "Since",
    commit: "Single commit",
    range: "Compare two commits",
    agent: "Last 20 turns",
    "last-turn": value.turnId ? turnPrompt(selectedTurn) : "Last turn",
  }[value.source];
  const revisionTitle = (id: string) =>
    choices.data?.find((commit) => commit.id === id)?.subject || shortRevision(id);
  const targetLabel =
    value.target === "WORKTREE"
      ? "current files"
      : value.target === LATEST_COMMIT_REF
        ? latestCommitTitle(targetCommit)
        : revisionTitle(value.target);
  const baseLabel =
    value.source === "commit" &&
    value.target === LATEST_COMMIT_REF &&
    value.base === `${value.target}^`
      ? "Parent of latest commit"
      : revisionTitle(value.base);
  const revisionLabel = `${baseLabel} → ${targetLabel}`;
  const selectionDescription =
    group === "Git"
      ? `${label}: ${revisionLabel}`
      : value.source === "agent"
        ? groups.Chat.detail
        : value.turnId
          ? promptDetails(selectedTurn)
          : "Latest completed prompt";
  const closeMenu = () => {
    setOpen(false);
    setFlyout(null);
  };
  const change = (next: DiffComparison) => {
    closeMenu();
    onChange(next);
  };
  const selectDefault = (name: ComparisonGroup) =>
    change(
      name === "Git" ? DEFAULT_DIFF_COMPARISON : { ...DEFAULT_DIFF_COMPARISON, source: "agent" },
    );
  const submenu = (name: ComparisonGroup) =>
    name === "Git" ? (
      <>
        <DropdownMenuItem
          aria-label="Uncommitted"
          aria-description={value.source === "git" ? "Default, selected" : "Default"}
          onSelect={() => selectDefault("Git")}
        >
          <FileDiffIcon aria-hidden />
          Uncommitted
          {value.source === "git" && <Selected />}
        </DropdownMenuItem>
        {gitActions.map(([source, title, ActionIcon]) => (
          <ComparisonMenuItem
            key={source}
            hint={commitUrl ? undefined : REPOSITORY_COMPARISON_HINT}
            aria-disabled={!commitUrl || undefined}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onSelect={(event) => {
              if (!commitUrl) {
                event.preventDefault();
                return;
              }
              closeMenu();
              setRevisionEditor({ url: commitUrl, source });
            }}
          >
            <ActionIcon />
            {title}
            {value.source === source && <Selected />}
          </ComparisonMenuItem>
        ))}
      </>
    ) : (
      <>
        <ComparisonMenuItem hint={CHAT_COVERAGE_HINT} onSelect={() => selectDefault("Chat")}>
          Last 20 turns{value.source === "agent" && <Selected />}
        </ComparisonMenuItem>
        <TurnMenu
          choices={prompts}
          turns={turns}
          selected={
            value.source === "last-turn" ? (selectedTurn?.id ?? selectedId ?? "latest") : undefined
          }
          onSelect={(turnId) => change({ ...DEFAULT_DIFF_COMPARISON, source: "last-turn", turnId })}
        />
      </>
    );
  const mobilePage = mobile && flyout !== null;
  const backToModes = () => {
    returnToRow.current = flyout;
    setFlyout(null);
  };
  useEffect(() => {
    if (mobilePage) {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    } else if (returnToRow.current) {
      menuRef.current
        ?.querySelector<HTMLElement>(`[data-comparison-row="${returnToRow.current}"]`)
        ?.focus();
      returnToRow.current = null;
    }
  }, [mobilePage]);

  return (
    <div
      className={
        compact
          ? "inline-flex min-w-0 shrink-0"
          : "workspace-control-header flex items-center gap-2 border-b border-border px-3 text-ui"
      }
    >
      <DropdownMenu
        modal={false}
        open={open}
        onOpenChange={(next) => {
          if (next) setOpen(true);
          else closeMenu();
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            ref={triggerRef}
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Diff comparison"
            aria-description={compact ? selectionDescription : label}
            tooltip="Compare changes"
            tooltipDescription={selectionDescription}
            className="h-7 min-w-0 max-w-44 gap-1 px-1.5 text-xs"
          >
            <Icon className="size-3.5 shrink-0" />
            <span className={cn("min-w-0 truncate", compact && "@max-[500px]/filespanel:hidden")}>
              {label}
            </span>
            <ChevronDownIcon className="size-3 shrink-0" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          ref={menuRef}
          align="end"
          className={cn(menuWidth, mobile && "[&_[role=menuitem]]:min-h-11")}
          onCloseAutoFocus={(event) => {
            if (activeEditor) event.preventDefault();
          }}
          onKeyDown={(event) => {
            if (mobilePage && event.key === "ArrowLeft") {
              event.preventDefault();
              backToModes();
            }
          }}
        >
          {!mobilePage && !selectedMode && (
            <>
              <DropdownMenuLabel className="whitespace-normal wrap-anywhere">
                Current comparison
                <span className="block font-normal text-foreground">{selectionDescription}</span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
            </>
          )}
          {mobilePage ? (
            <>
              <DropdownMenuItem
                onSelect={(event) => {
                  event.preventDefault();
                  backToModes();
                }}
              >
                <ChevronLeftIcon className="size-4" /> Back
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {submenu(flyout!)}
            </>
          ) : (
            (["Git", "Chat"] as const).map((name) => (
              <ComparisonFlyout
                key={name}
                mode={
                  compact && selectedMode === name
                    ? { ...groups[name], detail: selectionDescription }
                    : groups[name]
                }
                mobile={mobile}
                selected={selectedMode === name}
                disabled={name === "Chat" && (!sessionId || isTempConvId(sessionId))}
                open={flyout === name}
                onOpenChange={(next) =>
                  setFlyout((current) => (next ? name : current === name ? null : current))
                }
                onSelect={() => selectDefault(name)}
              >
                {flyout === name && submenu(name)}
              </ComparisonFlyout>
            ))
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {!compact && group === "Git" && (
        <span className="truncate text-xs text-muted-foreground">{revisionLabel}</span>
      )}
      {trailingAction}
      <Dialog
        open={!!activeEditor}
        onOpenChange={(next) => {
          if (!next) setRevisionEditor(undefined);
        }}
      >
        {activeEditor && choices.isLoading ? (
          <DialogContent>
            <DialogTitle>Choose revisions</DialogTitle>
            <ContentSkeleton label="Loading commits…" rows={2} />
            <Button variant="outline" onClick={() => setRevisionEditor(undefined)}>
              Cancel
            </Button>
          </DialogContent>
        ) : (
          activeEditor && (
            <RevisionComparisonDialog
              source={activeEditor.source}
              commits={choices.data ?? []}
              headCommit={choices.isError ? undefined : choices.data?.[0]}
              historyError={choices.error?.message}
              value={value}
              onChange={(next) => {
                setRevisionEditor(undefined);
                onChange(next);
              }}
              onCancel={() => setRevisionEditor(undefined)}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                triggerRef.current?.focus();
              }}
            />
          )
        )}
      </Dialog>
    </div>
  );
}

function ComparisonMenuItem({
  hint,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuItem> & { hint?: string }) {
  if (!hint) return <DropdownMenuItem {...props}>{children}</DropdownMenuItem>;
  return (
    <Tooltip>
      <DropdownMenuItem {...props} asChild>
        <TooltipTrigger asChild>
          <div>{children}</div>
        </TooltipTrigger>
      </DropdownMenuItem>
      <TooltipContent>{hint}</TooltipContent>
    </Tooltip>
  );
}

function ModeRow({
  mode,
  selected,
}: {
  mode: (typeof groups)[ComparisonGroup];
  selected: boolean;
}) {
  return (
    <>
      <mode.Icon className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block">{mode.label}</span>
        <span className="block text-xs whitespace-normal wrap-anywhere text-muted-foreground">
          {mode.detail}
        </span>
      </span>
      {selected && <CheckIcon className="size-3.5" />}
    </>
  );
}

function ComparisonFlyout({
  mode,
  selected,
  mobile,
  disabled,
  open,
  onOpenChange,
  onSelect,
  children,
}: {
  mode: (typeof groups)[ComparisonGroup];
  selected: boolean;
  mobile: boolean;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: () => void;
  children: ReactNode;
}) {
  const rowProps = {
    disabled,
    textValue: mode.label,
    "data-comparison-row": mode.label,
    "aria-label": mode.label,
    "aria-description": `${mode.detail}. Press Right Arrow for choices.`,
  };

  if (mobile) {
    return (
      <div role="presentation" className="flex gap-0.5">
        <DropdownMenuItem
          {...rowProps}
          className="flex-1"
          onKeyDown={(event) => {
            if (event.key !== "ArrowRight") return;
            event.preventDefault();
            onOpenChange(true);
          }}
          onSelect={(event) => {
            event.preventDefault();
            onSelect();
          }}
        >
          <ModeRow mode={mode} selected={selected} />
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={disabled}
          aria-label={`Choose ${mode.label.toLowerCase()} options`}
          className="min-h-11 min-w-11 justify-center"
          onSelect={(event) => {
            event.preventDefault();
            onOpenChange(true);
          }}
        >
          <ChevronRightIcon className="size-4" />
        </DropdownMenuItem>
      </div>
    );
  }
  return (
    <DropdownMenuSub open={open} onOpenChange={onOpenChange}>
      <DropdownMenuSubTrigger
        {...rowProps}
        className="relative"
        onClick={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest("[data-comparison-disclosure]")
          )
            return;
          event.preventDefault();
          onSelect();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onSelect();
        }}
      >
        <ModeRow mode={mode} selected={selected} />
        <span aria-hidden data-comparison-disclosure="" className="absolute inset-y-0 end-0 w-8" />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={menuWidth} sideOffset={-4}>
        {children}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function turnPrompt(turn?: ComparisonTurn) {
  return (
    turn?.initiating_message?.excerpt?.trim() ||
    (turn?.initiating_message ? "Attachment-only prompt" : "Prompt unavailable")
  );
}

function promptDetails(turn?: ComparisonTurn) {
  return turn?.initiating_message?.text?.trim() || turnPrompt(turn);
}

function Selected() {
  return (
    <span className="ml-auto inline-flex">
      <CheckIcon aria-hidden className="size-3.5" />
      <span className="sr-only">Selected</span>
    </span>
  );
}

function TurnMenu({
  choices,
  turns,
  selected,
  onSelect,
}: {
  choices: ReturnType<typeof useAgentTurnChoices>;
  turns: ComparisonTurn[];
  selected?: string;
  onSelect: (id?: string) => void;
}) {
  const latest = turns.find((turn) => turn.finished);
  const latestExcerpt = latest && turnPrompt(latest);
  return (
    <>
      <DropdownMenuItem
        disabled={choices.isSuccess && !turns.some((turn) => turn.finished)}
        onSelect={() => onSelect()}
      >
        <span className="min-w-0 flex-1">
          <span className="block">Last turn</span>
          {latestExcerpt && (
            <span
              className="block truncate text-xs text-muted-foreground"
              title={promptDetails(latest)}
            >
              {latestExcerpt}
            </span>
          )}
        </span>
        {selected === "latest" && <Selected />}
      </DropdownMenuItem>
      {turns.length > 0 && <DropdownMenuLabel>Recent prompts</DropdownMenuLabel>}
      {turns.map((turn) => (
        <DropdownMenuItem key={turn.id} onSelect={() => onSelect(turn.id)}>
          <span className="min-w-0 flex-1 truncate" title={promptDetails(turn)}>
            {turnPrompt(turn)}
          </span>
          {!turn.finished && <span className="text-xs text-muted-foreground">In progress</span>}
          {selected === turn.id && <Selected />}
        </DropdownMenuItem>
      ))}
      {choices.isLoading && <ContentSkeleton label="Loading prompts…" rows={1} className="p-1.5" />}
      {choices.isError && <MenuStatus>Could not load chat prompts.</MenuStatus>}
      {choices.isSuccess && turns.length === 0 && (
        <MenuStatus>No prompts available for this chat.</MenuStatus>
      )}
    </>
  );
}

function shortRevision(revision: string) {
  return /^[a-f0-9]{40,64}$/.test(revision) ? revision.slice(0, 7) : revision;
}

function latestCommitTitle(commit?: ComparisonCommit) {
  return commit
    ? `${latestCommitLabel} · ${commit.subject || shortRevision(commit.id)}`
    : latestCommitLabel;
}

function CommitRow({ commit, title }: { commit: CommitChoice; title?: string }) {
  const date = new Date(commit.timestamp * 1000);
  const subject = title ?? (commit.subject || "(No subject)");
  return (
    <span className="block min-w-0 flex-1">
      <span className="block truncate" title={subject}>
        {subject}
      </span>
      <span className="block truncate text-xs text-muted-foreground">
        <span className="font-mono">{shortRevision(commit.id)}</span>
        {" · "}
        <time dateTime={date.toISOString()}>{commitDate.format(date)}</time>
      </span>
    </span>
  );
}

function MenuStatus({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="px-1.5 py-1 text-xs whitespace-normal text-muted-foreground">
      {children}
    </p>
  );
}

function RevisionComparisonDialog({
  source,
  commits,
  headCommit,
  historyError,
  value,
  onChange,
  onCancel,
  onCloseAutoFocus,
}: {
  source: RevisionComparison;
  commits: CommitChoice[];
  headCommit?: CommitChoice;
  historyError?: string;
  value: DiffComparison;
  onChange: (value: DiffComparison) => void;
  onCancel: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const saved = value.source === source;
  const [base, setBase] = useState(saved ? value.base : (commits[1]?.id ?? commits[0]?.id ?? ""));
  const [target, setTarget] = useState(
    saved ? value.target : commits.length ? LATEST_COMMIT_REF : "",
  );
  const baseRef = base.trim();
  const targetRef = target.trim();
  const canCompare =
    source === "since"
      ? Boolean(baseRef)
      : source === "commit"
        ? Boolean(targetRef)
        : Boolean(baseRef && targetRef && baseRef !== targetRef);
  const title =
    source === "since" ? "Since" : source === "commit" ? "Single commit" : "Compare two commits";

  return (
    <DialogContent className="max-w-md" onCloseAutoFocus={onCloseAutoFocus}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>
          {source === "since"
            ? "Compare a revision with current files."
            : source === "commit"
              ? "Compare a commit with its parent."
              : "Choose or enter the base and target revisions."}
        </DialogDescription>
      </DialogHeader>
      {historyError && <p role="status">{historyError}</p>}
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canCompare) return;
          onChange({
            source,
            base:
              source === "commit"
                ? saved && targetRef === value.target
                  ? value.base
                  : `${targetRef}^`
                : baseRef,
            target: source === "since" ? "WORKTREE" : targetRef,
          });
        }}
      >
        {source !== "commit" && (
          <CommitField
            label={source === "since" ? "Commit revision" : "Base commit"}
            commits={commits}
            value={base}
            onChange={setBase}
          />
        )}
        {source !== "since" && (
          <CommitField
            label={source === "commit" ? "Commit revision" : "Target commit"}
            commits={commits}
            value={target}
            onChange={setTarget}
            allowLatest
            headCommit={headCommit}
          />
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={!canCompare}>
            Compare
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function CommitField({
  label,
  commits,
  value,
  onChange,
  allowLatest = false,
  headCommit,
}: {
  label: string;
  commits: CommitChoice[];
  value: string;
  onChange: (id: string) => void;
  allowLatest?: boolean;
  headCommit?: CommitChoice;
}) {
  const recent =
    (allowLatest && value === LATEST_COMMIT_REF) || commits.some((commit) => commit.id === value);
  const [manual, setManual] = useState(!recent);
  const fieldId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const selectRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (restoreFocus.current) {
      restoreFocus.current = false;
      (manual ? inputRef.current : selectRef.current)?.focus();
    }
  }, [manual]);
  return (
    <div className="flex flex-col items-stretch gap-2">
      <label htmlFor={fieldId}>{label}</label>
      {manual ? (
        <Input
          ref={inputRef}
          id={fieldId}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="font-mono"
        />
      ) : (
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger
            id={fieldId}
            ref={selectRef}
            aria-label={label}
            className="min-h-8 w-full min-w-0 text-left data-[size=default]:h-auto"
          >
            <SelectValue placeholder="Choose a recent commit" />
          </SelectTrigger>
          <SelectContent
            position="popper"
            sideOffset={4}
            className="w-(--radix-select-trigger-width)"
          >
            {value && !recent && (
              <SelectItem
                value={value}
                textValue={value}
                className="font-mono *:[span]:last:min-w-0"
              >
                <span title={value} className="min-w-0 truncate">
                  {value}
                </span>
              </SelectItem>
            )}
            {allowLatest && (
              <SelectItem
                value={LATEST_COMMIT_REF}
                textValue={latestCommitLabel}
                className="*:[span]:last:min-w-0"
              >
                {headCommit ? (
                  <CommitRow commit={headCommit} title={latestCommitTitle(headCommit)} />
                ) : (
                  latestCommitLabel
                )}
              </SelectItem>
            )}
            {commits.map((commit) => (
              <SelectItem
                key={commit.id}
                value={commit.id}
                textValue={commit.subject}
                className="*:[span]:last:min-w-0"
              >
                <CommitRow commit={commit} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {(commits.length > 0 || (allowLatest && recent)) && (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="self-start px-0"
          aria-label={`${manual ? "Choose a recent commit" : "Enter a ref"} for ${label.toLowerCase()}`}
          onClick={() => {
            restoreFocus.current = true;
            setManual(!manual);
          }}
        >
          {manual ? "Choose a recent commit" : "Enter a ref"}
        </Button>
      )}
    </div>
  );
}
