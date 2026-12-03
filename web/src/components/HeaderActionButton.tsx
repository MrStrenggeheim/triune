// Modified for Triune.
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { forwardRef, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Compact header chrome inside a separate, non-overlapping mobile touch target. */
export const HeaderActionButton = forwardRef<
  HTMLButtonElement,
  Omit<ComponentProps<typeof Button>, "asChild"> & { toolbar?: boolean }
>(function HeaderActionButton({ children, className, toolbar = false, ...props }, ref) {
  return (
    <Button
      ref={ref}
      type="button"
      variant="ghost"
      size={toolbar ? "icon-sm" : "icon-xs"}
      {...props}
      data-header-action-button
      className={cn(
        className,
        toolbar ? "size-7 max-md:size-11 pointer-coarse:size-11" : "size-6 max-md:size-11",
        "shrink-0 border-0 p-0 text-muted-foreground hover:text-foreground",
        "bg-transparent hover:bg-transparent active:bg-transparent dark:hover:bg-transparent aria-expanded:bg-transparent focus-visible:border-transparent focus-visible:ring-0",
      )}
    >
      <span
        data-header-action-surface
        className={cn(
          toolbar ? "size-7 rounded-lg" : "size-6 rounded-[var(--radius-md)]",
          "pointer-events-none relative flex shrink-0 items-center justify-center transition-colors [&_svg:not([data-icon-size])]:size-4 [&_svg:not([data-icon-size])]:p-0 group-hover/button:bg-[var(--workspace-control-hover)] group-active/button:bg-[var(--workspace-control-active)] group-focus-visible/button:ring-3 group-focus-visible/button:ring-ring/50",
          props["data-disclosure-trigger"] === undefined &&
            "group-aria-expanded/button:bg-[var(--workspace-control-active)]",
        )}
      >
        {children}
      </span>
    </Button>
  );
});

/** A single toolbar target with independent action and disclosure glyphs. */
export function HeaderDisclosureButton({
  children,
  active = false,
  "aria-expanded": expanded,
  ...props
}: Omit<ComponentProps<typeof HeaderActionButton>, "aria-expanded" | "toolbar"> & {
  "aria-expanded": boolean;
  active?: boolean;
}) {
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <HeaderActionButton
      {...props}
      toolbar
      aria-expanded={expanded}
      data-disclosure-trigger=""
      data-icon-active={active}
      iconFeedback="accent-stroke"
    >
      {children}
      <Chevron
        aria-hidden
        data-disclosure-chevron=""
        data-icon-size="custom"
        className="absolute right-[2px] bottom-[2px] size-[9px] text-muted-foreground"
      />
    </HeaderActionButton>
  );
}
