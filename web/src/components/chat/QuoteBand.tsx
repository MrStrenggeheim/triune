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
  sent,
  ...props
}: ComponentPropsWithoutRef<"blockquote"> & {
  leading?: ReactNode;
  trailing?: ReactNode;
  preview?: boolean;
  sent?: boolean;
}) {
  return (
    <blockquote
      {...props}
      data-quote-band=""
      className={cn(
        "m-0 flex min-w-0 gap-1.5 rounded-md px-2 py-1 text-ui text-foreground",
        sent
          ? "surface-inverse-inset group-[.is-user]:gap-2 group-[.is-user]:py-1.5"
          : "surface-inset",
        preview ? "items-center" : "items-start",
        className,
      )}
    >
      {leading}
      <QuoteIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 text-muted-foreground",
          !preview && "mt-1 group-[.is-user]:mt-0 group-[.is-user]:h-[1lh]",
        )}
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
