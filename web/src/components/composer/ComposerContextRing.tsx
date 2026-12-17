// Modified for Triune; inherited notices remain applicable.
import { ComposerActionButton } from "./ComposerActionButton";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { formatTokenCount } from "@/lib/formatCost";
import { cn } from "@/lib/utils";

/** Circumference of the progress ring (r=5.5). */
const RING_CIRCUMFERENCE = 2 * Math.PI * 5.5;

/**
 * Compact context-usage ring beside the composer send control.
 *
 * Grayscale by design — a near-full context window is a neutral fact, not an
 * error, so the ring never escalates to warning/destructive colors. Self-nulls
 * when there is nothing to show, so the landing/pre-session window (no context
 * figures) renders nothing.
 *
 * @param contextWindow - Total context window in tokens; ``<= 0``/``null``
 *   renders nothing (``0/0`` would be ``NaN%``).
 * @param tokensUsed - Tokens consumed so far, or ``null`` when unknown.
 */
export function ComposerContextRing({
  contextWindow,
  tokensUsed,
  className,
}: {
  contextWindow: number | null;
  tokensUsed: number | null;
  className?: string;
}) {
  if (
    contextWindow == null ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0 ||
    tokensUsed == null ||
    !Number.isFinite(tokensUsed) ||
    tokensUsed < 0
  )
    return null;

  const usedRatio = tokensUsed / contextWindow;
  const pct = Math.min(usedRatio, 1);
  // Arc, %, label, and tooltip all encode context USED: a fresh session
  // shows an empty ring at 0% and the ring fills as context is consumed.
  const usedArc = pct * RING_CIRCUMFERENCE;
  const usedPct = Math.round(usedRatio * 100);

  return (
    <Popover>
      <PopoverTrigger asChild>
        <ComposerActionButton
          tooltip={`${usedPct}% context used`}
          tooltipDescription={`${formatTokenCount(tokensUsed)} / ${formatTokenCount(contextWindow)} tokens`}
          type="button"
          data-testid="composer-context-ring"
          className={cn("p-0 text-muted-foreground", className)}
          aria-label={`${usedPct}% of context used`}
        >
          {/* Tight stroke bounds keep the visible icon-to-label gap consistent. */}
          <svg
            data-icon-size="16"
            viewBox="1.5 1.5 13 13"
            width="16"
            height="16"
            fill="none"
            aria-hidden="true"
          >
            {/* Track */}
            <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="2" opacity="0.2" />
            {/* Used arc — skipped at 0, where round linecaps would still paint a dot. */}
            {usedArc > 0 && (
              <circle
                cx="8"
                cy="8"
                r="5.5"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeDasharray={`${usedArc} ${RING_CIRCUMFERENCE}`}
                transform="rotate(-90 8 8)"
              />
            )}
          </svg>
        </ComposerActionButton>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        aria-label="Context window"
        className="w-64 max-w-[calc(100vw-1rem)] gap-[var(--popup-item-gap)]"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-[var(--popup-text-gap)]">
          <h2 className="font-medium">Context window</h2>
          <span className="text-sm tabular-nums text-muted-foreground">{usedPct}% used</span>
        </div>
        <p className="text-[length:calc(var(--text-ui)*1.5)] leading-tight font-medium tabular-nums">
          {tokensUsed.toLocaleString()}
          <span className="text-ui font-normal text-muted-foreground">
            {" "}
            / {contextWindow.toLocaleString()} tokens
          </span>
        </p>
        <Progress
          aria-label="Context used"
          value={pct * 100}
          getValueLabel={() => `${usedPct}% used`}
        />
      </PopoverContent>
    </Popover>
  );
}
