import { ContentSkeleton } from "@/components/ui/loading";
// Modified for Triune.
import { useEffect, useId, useState, useRef, type ComponentProps } from "react";
import { FileMentionMenu } from "@/components/FileMentionMenu";
import { Button } from "@/components/ui/button";
import { searchReferenceChats, type ChatLink, type ReferenceChat } from "@/lib/contextReferences";
import { useRebasePath } from "@/lib/routing";
import { getShareableLink } from "@/lib/sessionShareLink";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";

function lookupErrorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "Could not load chat references.";
}

export function ComposerMentionMenu({
  query,
  onReference,
  onDismiss,
  ...files
}: ComponentProps<typeof FileMentionMenu> & {
  query: string;
  onReference: (reference: ChatLink) => void;
  onDismiss?: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const authorField = useRef<HTMLElement | null>(null);
  const rebasePath = useRebasePath();
  const isMobile = useIsMobileViewport();
  const generation = useRef(0);
  const [chatCursor, setChatCursor] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = useId();
  const composing = useRef(false);
  const [chats, setChats] = useState<ReferenceChat[]>([]);
  const [error, setError] = useState("");
  const [search, setSearch] = useState<{ query: string; loading: boolean } | null>(null);
  const chatQuery = query.trimEnd();
  const currentSearch = search?.query === chatQuery;
  const loading = !currentSearch || search.loading;
  const pending = loading || !!files.loading;
  useEffect(() => {
    const controller = new AbortController();
    generation.current += 1;
    setSearch({ query: chatQuery, loading: true });
    setError("");
    setChats([]);
    setChatCursor(null);
    searchReferenceChats(chatQuery, false, controller.signal, undefined, false)
      .then(
        (page) => {
          if (!controller.signal.aborted) {
            setChats(page.data);
            setChatCursor(page.has_more ? page.next_cursor : null);
          }
        },
        (failure) => {
          if (!controller.signal.aborted) setError(lookupErrorMessage(failure));
        },
      )
      .finally(() => {
        if (!controller.signal.aborted) setSearch({ query: chatQuery, loading: false });
      });
    return () => {
      controller.abort();
      generation.current += 1;
    };
  }, [chatQuery]);
  useEffect(() => setActiveIndex(0), [query, files.entries, chats]);
  useEffect(() => {
    const menu = menuRef.current;
    const field = document.activeElement;
    const optionId = `${listId}-${activeIndex}`;
    if (
      !(field instanceof HTMLElement) ||
      !menu?.closest("[data-composer-card]")?.contains(field) ||
      !field.matches("textarea,[data-inline-mention-editor]")
    )
      return;
    authorField.current = field;
    if (!document.getElementById(optionId)) return;
    field.setAttribute("aria-autocomplete", "list");
    field.setAttribute("aria-controls", listId);
    field.setAttribute("aria-activedescendant", optionId);
    return () => {
      for (const attribute of ["aria-autocomplete", "aria-controls", "aria-activedescendant"])
        field.removeAttribute(attribute);
    };
  }, [activeIndex, listId, chats, files.entries, currentSearch]);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      const menu = menuRef.current;
      if (!menu || event.isComposing || event.keyCode === 229 || composing.current) return;
      const composer =
        menu.closest("[data-composer-card]") ?? menu.closest("form") ?? menu.parentElement;
      const inInput =
        event.target instanceof Element &&
        (event.target instanceof HTMLTextAreaElement ||
          event.target.hasAttribute("data-inline-mention-editor")) &&
        composer?.contains(event.target);
      if (!inInput && !(event.target instanceof Node && menu.contains(event.target))) return;
      if (event.key === "Escape" && onDismiss) {
        event.preventDefault();
        event.stopPropagation();
        if (!inInput) authorField.current?.focus();
        onDismiss();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (inInput && isMobile && event.key === "Enter") return;
      if (!["Enter", "Tab", "ArrowDown", "ArrowUp"].includes(event.key)) return;
      // Own the merged list before the composer's file-only controller or Send.
      const rows = Array.from(menu.querySelectorAll<HTMLElement>('[role="option"]'));
      // With no options, only guard against sending a query still being searched.
      if (!rows.length && !(pending && event.key === "Enter")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!rows.length) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        setActiveIndex(
          (index) => (index + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length,
        );
        return;
      }
      const row = rows[Math.min(activeIndex, rows.length - 1)];
      const selector =
        event.key === "Tab" && row.querySelector("[data-mention-attach]")
          ? "[data-mention-attach]"
          : "[data-mention-primary]";
      row.querySelector<HTMLButtonElement>(selector)?.click();
    };
    const start = () => {
      composing.current = true;
    };
    const end = () => {
      composing.current = false;
    };
    document.addEventListener("keydown", handle, true);
    document.addEventListener("compositionstart", start, true);
    document.addEventListener("compositionend", end, true);
    return () => {
      document.removeEventListener("keydown", handle, true);
      document.removeEventListener("compositionstart", start, true);
      document.removeEventListener("compositionend", end, true);
    };
  }, [activeIndex, isMobile, onDismiss, pending]);
  return (
    <div
      ref={menuRef}
      data-context-reference-picker
      onMouseDown={(event) => event.preventDefault()}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onDismiss?.();
      }}
      className="absolute bottom-full left-0 z-20 mb-2 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover p-2 shadow-menu"
    >
      <div className="relative min-h-10 [&>div]:static [&>div>div]:w-full [&>div>div]:border-0 [&>div>div]:shadow-none">
        <FileMentionMenu
          {...files}
          listId={listId}
          activeIndex={activeIndex}
          query={query}
          chats={currentSearch ? chats : undefined}
          onChooseChat={(row) =>
            onReference({
              version: 2,
              source_id: row.id,
              source_title: row.title,
              url: getShareableLink(row.id, rebasePath),
            })
          }
        />
        {!pending && !error && !chatCursor && !files.entries.length && !chats.length && (
          <p role="status" className="p-2 text-sm">
            No matching references
          </p>
        )}
      </div>
      {currentSearch && chatCursor && (
        <Button
          type="button"
          variant="ghost"
          disabled={loading}
          onClick={() => {
            const requestGeneration = ++generation.current;
            setSearch({ query: chatQuery, loading: true });
            searchReferenceChats(chatQuery, false, undefined, chatCursor, false)
              .then(
                (page) => {
                  if (generation.current !== requestGeneration) return;
                  setError("");
                  setChats((previous) => [...previous, ...page.data]);
                  setChatCursor(page.has_more ? page.next_cursor : null);
                },
                (failure) => {
                  if (generation.current === requestGeneration)
                    setError(lookupErrorMessage(failure));
                },
              )
              .finally(() => {
                if (generation.current === requestGeneration)
                  setSearch({ query: chatQuery, loading: false });
              });
          }}
        >
          More chats
        </Button>
      )}
      {loading && !files.loading && <ContentSkeleton label="Loading mentions…" rows={3} />}
      {currentSearch && error && (
        <p role="alert" className="p-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
