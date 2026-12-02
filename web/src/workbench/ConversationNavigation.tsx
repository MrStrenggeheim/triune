// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { createContext, useContext, type ReactNode } from "react";
import type { NavigateOptions, To } from "react-router-dom";
import { useNavigate } from "@/lib/routing";
import { useStableCallback } from "@/hooks/useStableCallback";

type Navigate = ReturnType<typeof useNavigate>;
const ConversationNavigationContext = createContext<Navigate | null>(null);

/** Retained panes can navigate without subscribing their readers to the current URL. */
export function ConversationNavigationProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const stableNavigate = useStableCallback((to: To | number, options?: NavigateOptions) =>
    typeof to === "number" ? navigate(to) : navigate(to, options),
  );
  return (
    <ConversationNavigationContext.Provider value={stableNavigate}>
      {children}
    </ConversationNavigationContext.Provider>
  );
}

export function useConversationNavigation() {
  return useContext(ConversationNavigationContext);
}
