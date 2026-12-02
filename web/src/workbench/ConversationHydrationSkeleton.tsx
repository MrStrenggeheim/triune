// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { ContentSkeleton } from "@/components/ui/loading";

export function ConversationHydrationSkeleton() {
  return (
    <ContentSkeleton
      label="Loading conversation"
      className="mx-auto max-w-3xl flex-1 pt-20"
      rows={5}
    />
  );
}
