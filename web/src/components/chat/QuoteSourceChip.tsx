// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useContext, type ReactNode } from "react";
import { referenceSourceUrl } from "@/lib/contextReferences";
import { ContextReferenceNavigationContext } from "@/lib/contextReferenceNavigation";
import { requestQuote } from "@/hooks/useQuoteNavigation";
import { readQuoteText } from "@/lib/quoteSource";
import { InlineReferencePill } from "./InlineReferencePill";

export function QuoteSourceChip({
  conversationId,
  itemId,
  children,
}: {
  conversationId: string;
  itemId: string;
  children: ReactNode;
}) {
  const navigation = useContext(ContextReferenceNavigationContext);
  return (
    <InlineReferencePill
      source
      href={referenceSourceUrl(conversationId, itemId)}
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          !navigation ||
          event.button ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        )
          return;
        event.preventDefault();
        const band = event.currentTarget.closest("[data-sent-quote]");
        if (band) requestQuote({ conversationId, itemId, text: readQuoteText(band) });
        navigation.openConversation(conversationId, { messageId: itemId });
      }}
    >
      {children}
    </InlineReferencePill>
  );
}
