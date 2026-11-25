// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useContext, type ReactNode } from "react";
import { MessagesSquareIcon } from "lucide-react";
import { Chip } from "@/components/ui/chip";
import { referenceSourceUrl } from "@/lib/contextReferences";
import { ContextReferenceNavigationContext } from "@/lib/contextReferenceNavigation";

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
    <a
      className="inline-flex min-w-0 max-w-[9rem] shrink-0 rounded-full align-middle focus-visible:outline-ring"
      href={referenceSourceUrl(conversationId, itemId)}
      onClick={(event) => {
        if (
          !navigation ||
          event.button ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        )
          return;
        event.preventDefault();
        navigation.openConversation(conversationId, { beside: true, messageId: itemId });
      }}
    >
      <Chip
        className="px-1.5 py-0 text-xs"
        leading={<MessagesSquareIcon aria-hidden className="size-3 shrink-0" />}
      >
        <span className="truncate">{children}</span>
      </Chip>
    </a>
  );
}
