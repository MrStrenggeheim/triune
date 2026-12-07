// Modified for Triune.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { skipToken, useQuery } from "@tanstack/react-query";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  GitCompareIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  MessageSquareIcon,
  WorkflowIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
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
import { useAgentTurnChoices } from "@/hooks/useWorkspaceComparisons";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse } from "@/lib/sessionsApi";
import { isTempConvId } from "@/lib/tempConversationId";
import { cn } from "@/lib/utils";
import { resourceBase } from "@/lib/workbenchWorkspace";
import {
  DEFAULT_WORKSPACE_COMPARISON,
  type ComparisonTurn,
  type WorkspaceComparison,
} from "@/lib/workspaceComparison";

export type DiffComparison = WorkspaceComparison;
export const DEFAULT_DIFF_COMPARISON = DEFAULT_WORKSPACE_COMPARISON;
export const REPOSITORY_COMPARISON_HINT =
  "Select a repository root as the panel folder to compare commits.";
const EMPTY_TURNS: ComparisonTurn[] = [];

const modes = {
  git: { label: "Git", Icon: GitCompareIcon, detail: "Uncommitted repositories changes" },
  "last-turn": {
    label: "Turn",
    Icon: WorkflowIcon,
    detail: "Captured edits from the last completed turn",
  },
  agent: { label: "Chat", Icon: MessageSquareIcon, detail: "Captured edits in this chat" },
  since: { label: "Since", Icon: HistoryIcon, detail: "From the previous commit to current files" },
} as const;

const menuWidth = "w-[330px] max-w-[calc(100vw-1.5rem)]";

interface CommitChoice {
  id: string;
  subject: string;
  timestamp: number;
}

type RevisionComparison = Extract<DiffComparison["source"], "since" | "commit" | "range">;

const commitDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function useCommitChoices(url: string | undefined, enabled: boolean) {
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
    retry: false,
  });
}

export function DiffComparisonControls({
  value,
  onChange,
  repositoryRoot = false,
  turns = EMPTY_TURNS,
  compact = false,
  sessionId,
  gitSessionId = sessionId,
  workspaceId,
  scopePath = "",
}: {
  value: DiffComparison;
  onChange: (value: DiffComparison) => void;
  repositoryRoot?: boolean;
  turns?: ComparisonTurn[];
  compact?: boolean;
  sessionId?: string;
  gitSessionId?: string;
  workspaceId?: string;
  scopePath?: string;
}) {
  const [open, setOpen] = useState(false);
  const [flyout, setFlyout] = useState<"turn" | "since" | null>(null);
  const [revisionEditor, setRevisionEditor] = useState<{
    url: string;
    source: RevisionComparison;
  }>();
  const [pendingDefaultUrl, setPendingDefaultUrl] = useState<string>();
  const mobileViewport = useIsMobileViewport();
  const coarsePointer = useIsCoarsePointer();
  const mobile = mobileViewport || coarsePointer;
  const rootHintId = useId();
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
  const choices = useCommitChoices(commitUrl, open && flyout === "since");
  const previousCommit = choices.data?.[1] ?? choices.data?.[0];
  useEffect(() => {
    if (!pendingDefaultUrl) return;
    if (!open || flyout !== "since" || pendingDefaultUrl !== commitUrl) {
      setPendingDefaultUrl(undefined);
    } else if (!choices.isFetching && (choices.isSuccess || choices.isError)) {
      setPendingDefaultUrl(undefined);
      if (choices.isSuccess && previousCommit) {
        setOpen(false);
        setFlyout(null);
        onChange({ source: "since", base: previousCommit.id, target: "WORKTREE" });
      }
    }
  }, [
    pendingDefaultUrl,
    commitUrl,
    open,
    flyout,
    choices.isError,
    choices.isFetching,
    choices.isSuccess,
    previousCommit,
    onChange,
  ]);
  const activeEditor = revisionEditor?.url === commitUrl ? revisionEditor : undefined;
  useEffect(() => {
    if (!activeEditor) setRevisionEditor(undefined);
  }, [activeEditor]);
  const source = value.source === "range" || value.source === "commit" ? "since" : value.source;
  const mode = modes[source];
  const revisionTitle = (id: string) => {
    const index = choices.data?.findIndex((commit) => commit.id === id) ?? -1;
    const subject = choices.data?.[index]?.subject;
    return subject ? (index === 0 ? `Latest: ${subject}` : subject) : shortRevision(id);
  };
  const revisionLabel = `${revisionTitle(value.base)} → ${value.target === "WORKTREE" ? "current files" : revisionTitle(value.target)}`;
  const selectedTurn = turns.find((turn) => turn.id === value.turnId);
  const selectionDescription =
    value.source === "last-turn"
      ? value.turnId === "current"
        ? "Current agent turn"
        : value.turnId
          ? (selectedTurn?.initiating_message?.excerpt ??
            selectedTurn?.label ??
            "Captured agent turn")
          : "Last completed agent turn"
      : source === "since"
        ? revisionLabel
        : mode.detail;
  const closeMenu = () => {
    setOpen(false);
    setFlyout(null);
    setPendingDefaultUrl(undefined);
  };
  const change = (next: DiffComparison) => {
    closeMenu();
    onChange(next);
  };
  const selectTurn = (turnId?: string) => change({ ...value, source: "last-turn", turnId });
  const selectSince = (base: string) => change({ source: "since", base, target: "WORKTREE" });
  const selectDefaultSince = () => {
    if (choices.isError && flyout === "since") void choices.refetch();
    setFlyout("since");
    setPendingDefaultUrl(commitUrl);
  };
  const turnChoices = () => (
    <TurnMenu
      sessionId={sessionId}
      path={scopePath}
      turns={turns}
      selected={value.source === "last-turn" ? (value.turnId ?? "latest") : undefined}
      onSelect={selectTurn}
    />
  );
  const commitChoices = (url: string) => (
    <CommitMenu
      choices={choices}
      selected={value.source === "since" ? value.base : undefined}
      onSelect={selectSince}
      onCompare={(revisionSource) => {
        closeMenu();
        setRevisionEditor({ url, source: revisionSource });
      }}
    />
  );
  const mobilePage = mobile && (flyout === "turn" || (flyout === "since" && !!commitUrl));
  const backToModes = () => {
    returnToRow.current = flyout === "turn" ? "Turn" : "Since";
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
            tooltip="Compare changes"
            tooltipDescription={`${mode.label}: ${selectionDescription}`}
            className="h-7 min-w-0 max-w-44 gap-1 px-1.5 text-xs"
          >
            <mode.Icon className="size-3.5 shrink-0" />
            <span className={compact ? "max-w-16 truncate" : "truncate"}>{mode.label}</span>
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
              {flyout === "turn" ? turnChoices() : commitChoices(commitUrl!)}
            </>
          ) : (
            <>
              <DropdownMenuLabel>Compare changes</DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => change(DEFAULT_DIFF_COMPARISON)}>
                <ModeRow mode={modes.git} selected={source === "git"} />
              </DropdownMenuItem>
              <ComparisonFlyout
                mode={modes["last-turn"]}
                selected={source === "last-turn"}
                mobile={mobile}
                open={flyout === "turn"}
                onOpenChange={(next) =>
                  setFlyout((current) => (next ? "turn" : current === "turn" ? null : current))
                }
                onSelect={() => selectTurn()}
              >
                {flyout === "turn" && turnChoices()}
              </ComparisonFlyout>
              <DropdownMenuItem
                onSelect={() => change({ ...value, source: "agent", turnId: undefined })}
              >
                <ModeRow mode={modes.agent} selected={source === "agent"} />
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {commitUrl ? (
                <ComparisonFlyout
                  mode={modes.since}
                  selected={source === "since"}
                  mobile={mobile}
                  open={flyout === "since"}
                  onOpenChange={(next) =>
                    setFlyout((current) => (next ? "since" : current === "since" ? null : current))
                  }
                  onSelect={selectDefaultSince}
                >
                  {flyout === "since" && commitChoices(commitUrl)}
                </ComparisonFlyout>
              ) : (
                <DropdownMenuItem
                  aria-label={modes.since.label}
                  aria-disabled="true"
                  aria-describedby={rootHintId}
                  className="cursor-not-allowed"
                  onSelect={(event) => event.preventDefault()}
                >
                  <modes.since.Icon className="size-4 opacity-50" />
                  <span className="min-w-0 flex-1">
                    <span className="block opacity-50">{modes.since.label}</span>
                    <span
                      id={rootHintId}
                      className="block text-xs whitespace-normal text-muted-foreground"
                    >
                      {REPOSITORY_COMPARISON_HINT}
                    </span>
                  </span>
                </DropdownMenuItem>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {!compact && (
        <span className="truncate text-xs text-muted-foreground">
          {source === "git" || source === "since"
            ? revisionLabel
            : "Recorded agent edits · captured coverage"}
        </span>
      )}
      <Dialog
        open={!!activeEditor}
        onOpenChange={(next) => {
          if (!next) setRevisionEditor(undefined);
        }}
      >
        {activeEditor && (
          <RevisionComparisonDialog
            source={activeEditor.source}
            commits={choices.data ?? []}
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
        )}
      </Dialog>
    </div>
  );
}

function ModeRow({
  mode,
  selected,
}: {
  mode: (typeof modes)[keyof typeof modes];
  selected: boolean;
}) {
  return (
    <>
      <mode.Icon className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block">{mode.label}</span>
        <span className="block text-xs whitespace-normal text-muted-foreground">{mode.detail}</span>
      </span>
      {selected && <CheckIcon className="size-3.5" />}
    </>
  );
}

function ComparisonFlyout({
  mode,
  selected,
  mobile,
  open,
  onOpenChange,
  onSelect,
  children,
}: {
  mode: (typeof modes)["last-turn" | "since"];
  selected: boolean;
  mobile: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: () => void;
  children: ReactNode;
}) {
  const rowProps = {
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
        onClick={(event) => {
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
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={menuWidth} sideOffset={-4}>
        {children}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function TurnMenu({
  sessionId,
  path,
  turns,
  selected,
  onSelect,
}: {
  sessionId?: string;
  path: string;
  turns: ComparisonTurn[];
  selected?: string;
  onSelect: (id?: string) => void;
}) {
  const choices = useAgentTurnChoices(sessionId, path, true);
  const capturedTurns = choices.data?.turns ?? turns;
  const latestExcerpt = capturedTurns.find((turn) => turn.finished)?.initiating_message?.excerpt;
  return (
    <>
      <DropdownMenuLabel>Captured turns</DropdownMenuLabel>
      <DropdownMenuItem
        disabled={choices.isSuccess && !capturedTurns.some((turn) => turn.finished)}
        onSelect={() => onSelect()}
      >
        <span className="min-w-0 flex-1">
          <span className="block">Last completed turn</span>
          {latestExcerpt && (
            <span className="block truncate text-xs text-muted-foreground" title={latestExcerpt}>
              {latestExcerpt}
            </span>
          )}
        </span>
        {selected === "latest" && <CheckIcon className="size-3.5" />}
      </DropdownMenuItem>
      {capturedTurns.map((turn) => (
        <DropdownMenuItem key={turn.id} onSelect={() => onSelect(turn.id)}>
          <span
            className="min-w-0 flex-1 truncate"
            title={turn.initiating_message?.excerpt ?? turn.label}
          >
            {turn.initiating_message?.excerpt ?? turn.label}
          </span>
          {!turn.finished && <span className="text-xs text-muted-foreground">In progress</span>}
          {selected === turn.id && <CheckIcon className="size-3.5" />}
        </DropdownMenuItem>
      ))}
      {choices.isLoading && (
        <ContentSkeleton label="Loading captured turns…" rows={1} className="p-1.5" />
      )}
      {choices.isError && <MenuStatus>{choices.error.message}</MenuStatus>}
      {choices.isSuccess && capturedTurns.length === 0 && (
        <MenuStatus>
          No captured turns for this chat. Shell commands can change files without recording a
          patch.
        </MenuStatus>
      )}
    </>
  );
}

function shortRevision(revision: string) {
  return /^[a-f0-9]{40,64}$/.test(revision) ? revision.slice(0, 7) : revision;
}

function CommitRow({ commit, latest }: { commit: CommitChoice; latest: boolean }) {
  const date = new Date(commit.timestamp * 1000);
  const subject = commit.subject || "(No subject)";
  return (
    <span className="block min-w-0 flex-1">
      <span className="block truncate" title={subject}>
        {latest ? `Latest: ${subject}` : subject}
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

function CommitMenu({
  choices,
  selected,
  onSelect,
  onCompare,
}: {
  choices: ReturnType<typeof useCommitChoices>;
  selected?: string;
  onSelect: (id: string) => void;
  onCompare: (source: RevisionComparison) => void;
}) {
  const commits = choices.data ?? [];
  return (
    <>
      {choices.isLoading && <ContentSkeleton label="Loading commits…" rows={2} className="p-1.5" />}
      {choices.isError && <MenuStatus>{choices.error.message}</MenuStatus>}
      {choices.isSuccess && commits.length === 0 && <MenuStatus>No commits yet.</MenuStatus>}
      {commits.map((commit, index) => (
        <DropdownMenuItem
          key={commit.id}
          textValue={commit.subject}
          onSelect={() => onSelect(commit.id)}
        >
          <CommitRow commit={commit} latest={index === 0} />
          {(selected === commit.id || (selected === "HEAD" && index === 0)) && (
            <CheckIcon className="size-3.5" />
          )}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => onCompare("since")}>
        <HistoryIcon className="size-4" /> Enter revision for Since…
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => onCompare("commit")}>
        <GitCommitHorizontalIcon className="size-4" /> Compare single commit…
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => onCompare("range")}>
        <GitCompareIcon className="size-4" /> Compare two commits…
      </DropdownMenuItem>
    </>
  );
}

function RevisionComparisonDialog({
  source,
  commits,
  value,
  onChange,
  onCancel,
  onCloseAutoFocus,
}: {
  source: RevisionComparison;
  commits: CommitChoice[];
  value: DiffComparison;
  onChange: (value: DiffComparison) => void;
  onCancel: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const saved = value.source === source;
  const [base, setBase] = useState(saved ? value.base : (commits[1]?.id ?? ""));
  const [target, setTarget] = useState(saved ? value.target : (commits[0]?.id ?? ""));
  const baseRef = base.trim();
  const targetRef = target.trim();
  const canCompare =
    source === "since"
      ? Boolean(baseRef)
      : source === "commit"
        ? Boolean(targetRef)
        : Boolean(baseRef && targetRef && baseRef !== targetRef);
  const title =
    source === "since"
      ? "Enter revision for Since"
      : source === "commit"
        ? "Compare single commit"
        : "Compare two commits";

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
}: {
  label: string;
  commits: CommitChoice[];
  value: string;
  onChange: (id: string) => void;
}) {
  const recent = commits.some((commit) => commit.id === value);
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
            {commits.map((commit, index) => (
              <SelectItem
                key={commit.id}
                value={commit.id}
                textValue={commit.subject}
                className="*:[span]:last:min-w-0"
              >
                <CommitRow commit={commit} latest={index === 0} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {commits.length > 0 && (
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
