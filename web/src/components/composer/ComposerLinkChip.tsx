// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
import { GitPullRequestIcon, Link2Icon } from "lucide-react";
import { Chip } from "@/components/ui/chip";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { composerPullRequestLabel, type ComposerLink } from "@/lib/composerLinks";

export function ComposerLinkChip({ link, onRemove }: { link: ComposerLink; onRemove: () => void }) {
  const url = new URL(link.href);
  const Icon = composerPullRequestLabel(url) ? GitPullRequestIcon : Link2Icon;
  return (
    <Chip
      variant="reference"
      leading={null}
      remove={{ label: `Remove link ${url.hostname}`, onClick: onRemove }}
      className="surface-inset max-w-[min(100%,12rem)]"
      data-composer-link-chip=""
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex min-w-0 items-center gap-1">
            <Icon aria-hidden className="size-3 shrink-0" />
            <span className="min-w-0 truncate">{link.label}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent>{link.href}</TooltipContent>
      </Tooltip>
    </Chip>
  );
}
