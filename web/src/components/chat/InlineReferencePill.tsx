// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { MessagesSquareIcon, type LucideIcon } from "lucide-react";
import type { ComponentProps, MouseEventHandler, ReactNode } from "react";
import { Chip } from "@/components/ui/chip";
import { cn } from "@/lib/utils";

export function InlineReferencePill({
  children,
  icon: Icon = MessagesSquareIcon,
  href,
  target,
  rel,
  title,
  onClick,
  onActivate,
  remove,
  source = false,
}: {
  children: ReactNode;
  icon?: LucideIcon;
  href?: string;
  target?: string;
  rel?: string;
  title?: string;
  onClick?: MouseEventHandler<HTMLAnchorElement>;
  onActivate?: () => void;
  remove?: ComponentProps<typeof Chip>["remove"];
  source?: boolean;
}) {
  const label = (
    <>
      <Icon aria-hidden className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{children}</span>
    </>
  );
  const actionClass =
    "inline-flex min-w-0 items-center gap-1 rounded-full focus-visible:outline-ring";
  return (
    <Chip
      data-inline-reference-pill=""
      data-quote-source={source || undefined}
      leading={null}
      remove={remove}
      className={cn(
        "max-w-36 bg-muted px-1.5 py-px align-middle text-xs leading-[1.4] font-normal text-foreground",
        "in-data-[quote-band]:border-0 in-data-[quote-band]:bg-[#f9f8fb] in-data-[quote-band]:dark:bg-[var(--workspace-control-active)]",
        "hover:bg-[var(--workspace-control-active)] in-data-[quote-band]:hover:bg-[var(--workspace-control-hover)]",
      )}
    >
      {href ? (
        <a
          className={actionClass}
          href={href}
          target={target}
          rel={rel}
          title={title}
          onClick={onClick}
        >
          {label}
        </a>
      ) : (
        <button type="button" className={actionClass} title={title} onClick={onActivate}>
          {label}
        </button>
      )}
    </Chip>
  );
}
