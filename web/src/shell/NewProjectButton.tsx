// Modified for Triune.
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { type CSSProperties, useLayoutEffect, useState } from "react";
import { PlusIcon, SmilePlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TooltipButton } from "@/components/ui/tooltip";
import { EmojiPicker } from "@/components/ProjectIconPicker";
import { useCreateProject } from "@/hooks/useConversations";
import { cn } from "@/lib/utils";

/**
 * "New project" control in the Projects group header. Opens a dialog that
 * creates an EMPTY first-class project (`POST /v1/projects`) — the capability
 * the legacy label model can't express. On success the new folder is expanded
 * (via `onCreated`) so the user can immediately file sessions into it.
 */
export function NewProjectButton({ onCreated }: { onCreated: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [icon, setIcon] = useState<string | undefined>(undefined);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const createProject = useCreateProject();
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const viewport = useProjectViewport(open);
  const compact = viewport.width < 768 || viewport.height < 500;
  const height = `var(--triune-viewport-height, ${viewport.height}px)`;
  const bounds = {
    top: `calc(${viewport.top}px + ${height} / 2)`,
    maxHeight: `calc(${height} - var(--triune-safe-top, 0px) - var(--triune-safe-bottom, 0px) - 1rem)`,
  };

  // Keep the field and any validation feedback above the fixed action row.
  useLayoutEffect(() => {
    if (!body) return;
    const reveal = () => {
      body.scrollTop = body.scrollHeight;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(body);
    return () => observer.disconnect();
  }, [body, createProject.error]);

  const submit = () => {
    const trimmed = name.trim();
    if (!trimmed || createProject.isPending) return;
    createProject.mutate(
      { name: trimmed, icon },
      {
        onSuccess: (project) => {
          setOpen(false);
          setName("");
          setIcon(undefined);
          onCreated(project.name);
        },
      },
    );
  };

  const tile = (
    <TooltipButton
      type="button"
      aria-label="Choose project icon"
      data-testid="new-project-icon"
      className={cn(
        "flex size-[38px] shrink-0 cursor-pointer items-center justify-center transition-colors",
        icon ? "bg-muted" : "bg-tag-pink",
      )}
    >
      {icon ? (
        <span className="text-xl leading-none">{icon}</span>
      ) : (
        <SmilePlusIcon className="size-4 text-brand-accent" />
      )}
    </TooltipButton>
  );
  const picker = (
    <EmojiPicker
      width={viewport.width}
      onSelect={(native) => {
        setIcon(native);
        setEmojiOpen(false);
      }}
    />
  );

  return (
    <>
      <HeaderActionButton
        type="button"
        variant="ghost"
        aria-label="New project"
        data-testid="new-project"
        className="text-muted-foreground"
        onClick={(e) => {
          e.stopPropagation();
          setName("");
          setIcon(undefined);
          createProject.reset();
          setOpen(true);
        }}
      >
        <PlusIcon className="size-3.5" />
      </HeaderActionButton>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          style={bounds}
          className={cn(
            "flex flex-col gap-2",
            compact &&
              "gap-3 p-4 [&>[data-slot=dialog-close]]:top-4 [&>[data-slot=dialog-close]]:right-4",
          )}
          onClick={(e) => e.stopPropagation()}
          // emoji-mart preventDefaults the pointer event, so Radix's own
          // outside-dismissal never fires for clicks elsewhere in the modal.
          // Catch them in the capture phase and close the picker ourselves,
          // unless the pointer is inside the picker or on its trigger tile.
          onPointerDownCapture={(e) => {
            if (compact || !emojiOpen) return;
            const target = e.target as Element;
            if (
              target.closest('[data-slot="popover-content"]') ||
              target.closest('[data-testid="new-project-icon"]')
            )
              return;
            setEmojiOpen(false);
          }}
        >
          <DialogHeader className="shrink-0">
            <DialogTitle>New project</DialogTitle>
          </DialogHeader>
          <div
            ref={setBody}
            className={cn(
              "-m-1.5 grid min-h-0 content-start overflow-y-auto overscroll-contain p-1.5",
              compact ? "gap-3" : "gap-4",
            )}
          >
            <DialogDescription>
              Create an empty project, then file sessions into it from a session's menu.
            </DialogDescription>
            <div className="focus-field flex min-h-10 items-stretch overflow-hidden rounded-lg border border-input">
              {compact ? (
                <Dialog open={emojiOpen} onOpenChange={setEmojiOpen}>
                  <DialogTrigger asChild>{tile}</DialogTrigger>
                  <DialogContent
                    aria-describedby={undefined}
                    className="emoji-picker-popover w-max max-w-[calc(100%-1rem)] gap-0 overflow-hidden rounded-lg p-0 shadow-menu ring-1 ring-foreground/10 [&>[data-slot=dialog-close]]:top-0 [&>[data-slot=dialog-close]]:right-3"
                    style={
                      {
                        ...bounds,
                        "--emoji-picker-height": `min(420px, calc(${bounds.maxHeight} - 2.75rem))`,
                      } as CSSProperties
                    }
                    onWheel={(e) => e.stopPropagation()}
                  >
                    <DialogTitle className="flex h-11 items-center pl-4 text-ui font-bold">
                      Project icon
                    </DialogTitle>
                    {picker}
                  </DialogContent>
                </Dialog>
              ) : (
                <Popover open={emojiOpen} onOpenChange={setEmojiOpen}>
                  <PopoverTrigger asChild>{tile}</PopoverTrigger>
                  <PopoverContent
                    align="start"
                    collisionPadding={8}
                    style={
                      {
                        "--emoji-picker-height":
                          "min(420px, var(--radix-popover-content-available-height))",
                      } as CSSProperties
                    }
                    className="emoji-picker-popover flex max-h-[var(--radix-popover-content-available-height)] w-auto flex-col overflow-hidden p-0"
                    // The dialog scroll lock cannot see emoji-mart's shadow DOM.
                    onWheel={(e) => e.stopPropagation()}
                    onInteractOutside={() => setEmojiOpen(false)}
                  >
                    {picker}
                  </PopoverContent>
                </Popover>
              )}
              <input
                autoFocus
                aria-label="Project name"
                className="w-full min-w-0 bg-transparent px-3 py-2 text-ui"
                placeholder="Project name…"
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            </div>
            {createProject.isError && (
              <p className="text-ui wrap-anywhere text-destructive" role="alert">
                {(createProject.error as Error).message}
              </p>
            )}
          </div>
          <DialogFooter
            className={cn(
              "shrink-0 border-t-0 bg-transparent",
              compact ? "m-0 flex-row p-0 [&>button]:h-10 [&>button]:flex-1" : "mt-2",
            )}
          >
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOpen(false)}
              disabled={createProject.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              data-testid="new-project-confirm"
              loading={createProject.isPending}
              disabled={name.trim() === ""}
              onClick={submit}
            >
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// Mobile browsers can shrink only the visual viewport when the keyboard opens.
function useProjectViewport(open: boolean) {
  const [size, setSize] = useState({ width: 0, height: 0, top: 0 });
  useLayoutEffect(() => {
    if (!open) return;
    const viewport = window.visualViewport;
    const measure = () => {
      const visible = viewport?.scale === 1 ? viewport : null;
      setSize({
        width: window.innerWidth,
        height: visible?.height ?? window.innerHeight,
        top: visible?.offsetTop ?? 0,
      });
    };
    measure();
    window.addEventListener("resize", measure);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    return () => {
      window.removeEventListener("resize", measure);
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
    };
  }, [open]);
  return size;
}
