// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useWorkbench } from "@/workbench/WorkbenchContext";

/** A file can own the keyboard while the dock's last selected chat remains visible. */
export function useNativeChatPane(
  conversationId: string | null,
  visible: boolean,
  focused: boolean,
) {
  const dock = useWorkbench();
  return (
    visible &&
    (focused ||
      (dock?.focusedConversationId === conversationId &&
        (dock.focusedViewKind === "files" || dock.focusedViewKind === "preview")))
  );
}
