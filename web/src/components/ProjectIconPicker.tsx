// Modified for Triune.
import { ContentSkeleton } from "@/components/ui/loading";
import { TooltipButton } from "@/components/ui/tooltip";
// Emoji icon picker for projects. Two exports:
//   - `EmojiPicker`: a themed emoji-mart picker, code-split so its ~600KB
//     dataset never lands in the main bundle (loaded on first open).
//   - `ProjectLandingIcon`: the big project-header icon on the new-chat landing
//     — pink folder by default, the chosen emoji in a gray tile once set, with
//     hover-revealed edit/remove affordances (the OMNI-3742 design).

import { type CSSProperties, lazy, Suspense, useState } from "react";
import { FolderIcon, Loader2Icon, PencilIcon, Trash2Icon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useResolvedThemeMode } from "@/components/theme/useResolvedThemeMode";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useUpdateProjectConfig } from "@/hooks/useConversations";
import type { ProjectConfig } from "@/lib/projectsApi";
import { cn } from "@/lib/utils";

// Load both together. emoji-mart mutates its category list on initialization,
// so overlapping async data callbacks can insert "Frequently used" twice.
const Picker = lazy(async () => {
  const [{ default: EmojiMart }, { default: data }] = await Promise.all([
    import("@emoji-mart/react"),
    import("@emoji-mart/data"),
  ]);
  return {
    default: function LoadedPicker({
      onSelect,
      perLine,
    }: {
      onSelect: (native: string) => void;
      perLine: number;
    }) {
      const mode = useResolvedThemeMode();
      return (
        <EmojiMart
          data={data}
          onEmojiSelect={(emoji: { native: string }) => onSelect(emoji.native)}
          theme={mode}
          navPosition="top"
          previewPosition="none"
          skinTonePosition="none"
          maxFrequentRows={2}
          perLine={perLine}
          autoFocus
        />
      );
    },
  };
});

/** A themed emoji-mart picker. Calls `onSelect` with the chosen unicode glyph. */
export function EmojiPicker({
  onSelect,
  width,
}: {
  onSelect: (native: string) => void;
  width?: number;
}) {
  // Reserve 28px of picker chrome and two 8px viewport insets around 36px cells.
  const perLine = width ? Math.max(1, Math.min(8, Math.floor((width - 44) / 36))) : 8;
  return (
    <Suspense
      fallback={
        <ContentSkeleton
          label="Loading icons…"
          className="h-[var(--emoji-picker-height,420px)] w-[316px] max-w-[calc(100vw-1rem)]"
          rows={8}
        />
      }
    >
      <Picker onSelect={onSelect} perLine={perLine} />
    </Suspense>
  );
}

/**
 * The project-header icon on the new-chat landing. Reads/writes the emoji
 * through the project's `config.icon`, merging so the other stored defaults
 * (host / workspace / agent) survive an icon change or removal. A label-only
 * folder (`projectId === null`) is promoted on demand by the mutation.
 *
 * `configReady` gates editing: the PATCH replaces the whole config blob, so a
 * write before the config has loaded would merge onto `{}` and silently wipe
 * those defaults. The caller passes `true` only once the config has resolved
 * (or when there's no first-class config to lose).
 */
export function ProjectLandingIcon({
  projectId,
  projectName,
  config,
  configReady,
}: {
  projectId: string | null;
  projectName: string;
  config: ProjectConfig | undefined;
  configReady: boolean;
}) {
  const [open, setOpen] = useState(false);
  const update = useUpdateProjectConfig();
  const icon = config?.icon;

  const openPicker = () => {
    if (configReady) setOpen(true);
  };
  const save = (native: string) => {
    if (!configReady) return;
    update.mutate({
      id: projectId,
      name: projectName,
      config: { ...(config ?? {}), icon: native },
    });
    setOpen(false);
  };
  const clear = () => {
    if (!configReady) return;
    const next = { ...(config ?? {}) };
    delete next.icon;
    update.mutate({ id: projectId, name: projectName, config: next });
  };

  return (
    <span className="group/icon relative flex h-16 shrink-0 items-center">
      {/* Edit / remove affordances, revealed above the tile on hover. Remove is
          hidden until an emoji is set (nothing to reset to). */}
      <div className="absolute -top-1 left-1/2 flex -translate-x-1/2 -translate-y-full items-center gap-0.5 rounded-lg bg-popover p-0.5 opacity-0 shadow-menu ring-1 ring-foreground/10 transition-opacity focus-within:opacity-100 group-hover/icon:opacity-100">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Change project icon"
          data-testid="project-icon-edit"
          disabled={!configReady}
          onClick={openPicker}
        >
          <PencilIcon className="size-3.5" />
        </Button>
        {icon ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Remove project icon"
            data-testid="project-icon-remove"
            disabled={!configReady}
            onClick={clear}
          >
            <Trash2Icon className="size-3.5" />
          </Button>
        ) : null}
      </div>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <TooltipButton
            type="button"
            aria-label="Project icon"
            data-testid="project-icon-tile"
            onClick={openPicker}
            className={cn(
              "flex size-14 cursor-pointer items-center justify-center rounded-xl transition-colors",
              icon ? "bg-muted" : "bg-tag-pink",
            )}
          >
            {update.isPending ? (
              <Loader2Icon className="size-6 animate-spin text-muted-foreground" />
            ) : icon ? (
              <span className="text-[30px] leading-none">{icon}</span>
            ) : (
              <FolderIcon className="size-6 text-brand-accent" />
            )}
          </TooltipButton>
        </PopoverAnchor>
        <PopoverContent
          align="center"
          // Publish the collision-aware available viewport height (capped at the
          // picker's natural size) so the .emoji-picker-popover rule in index.css
          // shrinks emoji-mart to fit and it scrolls internally on short screens.
          collisionPadding={8}
          style={
            {
              "--emoji-picker-height": "min(420px, var(--radix-popover-content-available-height))",
            } as CSSProperties
          }
          className="emoji-picker-popover w-auto border-0 bg-transparent p-0 shadow-none ring-0"
        >
          <EmojiPicker onSelect={save} />
        </PopoverContent>
      </Popover>
    </span>
  );
}
