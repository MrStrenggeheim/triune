// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QuoteIcon } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import type { ReplyQuote } from "@/lib/replyDraft";
import { cn } from "@/lib/utils";
import { QuoteSourceChip } from "./QuoteSourceChip";

export function QuoteBand({
  children,
  className,
  leading,
  trailing,
  preview,
  ...props
}: ComponentPropsWithoutRef<"blockquote"> & {
  leading?: ReactNode;
  trailing?: ReactNode;
  preview?: boolean;
}) {
  return (
    <blockquote
      {...props}
      data-quote-band=""
      className={cn(
        "m-0 flex min-w-0 gap-1.5 rounded-md bg-[color-mix(in_oklab,var(--accent)_82%,var(--card))] px-2 py-1 text-ui text-foreground",
        preview ? "items-center" : "items-start",
        className,
      )}
    >
      {leading}
      <QuoteIcon
        aria-hidden
        className={cn("size-3 shrink-0 text-muted-foreground", !preview && "mt-1")}
      />
      <div className={cn("min-w-0 flex-1", preview ? "truncate" : "wrap-anywhere")}>{children}</div>
      {trailing}
    </blockquote>
  );
}

export function QuoteExcerpt({
  quote,
  ...props
}: Omit<ComponentPropsWithoutRef<typeof QuoteBand>, "children" | "preview"> & {
  quote: Pick<ReplyQuote, "source" | "text">;
}) {
  const firstLineEnd = quote.text.search(/[\r\n]/);
  return (
    <QuoteBand {...props} preview>
      {quote.source && (
        <>
          <QuoteSourceChip
            conversationId={quote.source.conversationId}
            itemId={quote.source.itemId}
          >
            {quote.source.title}
          </QuoteSourceChip>{" "}
        </>
      )}
      {firstLineEnd === -1 ? quote.text : `${quote.text.slice(0, firstLineEnd)}…`}
    </QuoteBand>
  );
}
