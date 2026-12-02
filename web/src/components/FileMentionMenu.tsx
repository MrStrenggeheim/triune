import { ContentSkeleton } from "@/components/ui/loading";
// Modified for Triune.
import { TooltipButton } from "@/components/ui/tooltip";
import { useEffect, useRef } from "react";
import { FileTextIcon, FolderIcon, MessageCircleIcon, PlusIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { WorkspaceFile } from "@/hooks/useWorkspaceChangedFiles";
import type { ReferenceChat } from "@/lib/contextReferences";
import { parseMentionToken, rankMentionEntries } from "@/lib/composerMentions";

const EMPTY_CHATS: ReferenceChat[] = [];

interface FileMentionMenuProps {
  /** Directory currently being browsed ("" = workspace root). */
  currentDir: string;
  /** Index of the highlighted row (-1 = none). */
  activeIndex: number;
  /** Entries of the current directory (folders first), already filtered + capped. */
  entries: WorkspaceFile[];
  /**
   * True while the directory listing is still fetching (cold-boot root load or
   * a sub-directory's first load). Renders a loading row so "@" gives feedback
   * instead of appearing dead while ``entries`` is transiently empty.
   */
  loading?: boolean;
  /** Open (drill into) a folder by its workspace-relative path. */
  onOpenDir: (path: string) => void;
  /** Attach a file (isDir=false) or whole folder (isDir=true) as a unit. */
  onAttach: (path: string, isDir: boolean) => void;
  listId?: string;
  query?: string;
  chats?: ReferenceChat[];
  onChooseChat?: (chat: ReferenceChat) => void;
  onEmpty?: () => void;
}

/**
 * Floating drill-down file/folder browser shown when the user types ``@`` in
 * a native coding-agent session. Folders open (drill in) on click so nested
 * files are reachable; a file attaches on click, and a folder's ``+`` button
 * attaches the whole directory as a unit. Mirrors {@link SlashCommandMenu}'s
 * keep-the-active-row-visible behaviour. Exported for direct unit testing.
 */
export function FileMentionMenu({
  currentDir,
  listId,
  activeIndex,
  entries,
  loading = false,
  onOpenDir,
  onAttach,
  query = "",
  chats = EMPTY_CHATS,
  onChooseChat,
  onEmpty,
}: FileMentionMenuProps) {
  const rows = rankMentionEntries(
    [
      ...entries.map((entry) => ({ ...entry, chat: undefined as ReferenceChat | undefined })),
      ...chats.map((chat) => ({
        type: "chat",
        path: chat.id,
        name: chat.title,
        chat,
        matchesQuery: true,
      })),
    ],
    parseMentionToken(query).filter,
  );
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!rows.length && !loading) onEmpty?.();
  }, [rows.length, loading, onEmpty]);
  useEffect(() => {
    if (activeIndex < 0 || !listRef.current) return;
    listRef.current.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, entries, chats]);
  if (rows.length === 0 && !loading) return null;

  return (
    <div className="absolute bottom-full left-0 z-10 mb-2 flex items-end gap-2">
      <div
        data-testid="file-mention-menu"
        className="w-80 max-w-[calc(100vw-2rem)] shrink-0 overflow-hidden rounded-[12px] border border-border bg-popover p-2 shadow-menu dark:backdrop-blur-xl dark:backdrop-saturate-150"
      >
        <div className="flex items-center justify-between gap-2 px-1.5 py-1 text-sm font-medium text-muted-foreground">
          <span className="truncate">{currentDir ? `/${currentDir}` : "Workspace"}</span>
          <span className="shrink-0 text-[10px]">↵ open · ⇥ attach</span>
        </div>
        {rows.length === 0 && loading ? (
          <ContentSkeleton label="Loading files…" rows={3} />
        ) : (
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label="Mention suggestions"
            className="max-h-80 overflow-y-auto"
          >
            {rows.map((entry, i) => {
              const isDir = entry.type === "directory";
              return (
                <div
                  key={`${entry.type}:${entry.path}`}
                  id={listId ? `${listId}-${i}` : undefined}
                  role="option"
                  aria-selected={i === activeIndex}
                  data-testid={`file-mention-item-${i}`}
                  data-active={i === activeIndex ? "true" : undefined}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-ui text-foreground",
                    i === activeIndex && "bg-muted dark:bg-muted/50",
                  )}
                >
                  <TooltipButton
                    type="button"
                    data-mention-primary
                    // preventDefault keeps the textarea focused while clicking.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() =>
                      entry.chat
                        ? onChooseChat?.(entry.chat)
                        : isDir
                          ? onOpenDir(entry.path)
                          : onAttach(entry.path, false)
                    }
                    className="flex min-w-0 flex-1 items-center gap-2 hover:text-foreground"
                    title={
                      entry.chat
                        ? entry.name
                        : isDir
                          ? `Open ${entry.name}`
                          : `Attach ${entry.name}`
                    }
                  >
                    {entry.chat ? (
                      <MessageCircleIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : isDir ? (
                      <FolderIcon className="size-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                    ) : (
                      <FileTextIcon className="size-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                    )}
                    <span className="truncate">
                      {entry.name}
                      {isDir ? "/" : ""}
                    </span>
                  </TooltipButton>
                  {isDir && (
                    <TooltipButton
                      type="button"
                      data-mention-attach
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onAttach(entry.path, true)}
                      className="flex shrink-0 items-center gap-0.5 rounded-md border border-border px-1.5 py-0.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                      aria-label={`Attach whole folder ${entry.name}`}
                      title={`Attach whole folder ${entry.name}`}
                    >
                      <PlusIcon className="size-3" />
                      folder
                    </TooltipButton>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
