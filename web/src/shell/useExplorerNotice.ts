import { useMemo } from "react";
import { useNotificationNotice } from "@/hooks/useNotificationNotice";
import type { NotifyInput } from "@/lib/notifications";

/** Keep repeated search refreshes on the same notification entry. */
export function useExplorerNotice(id: string, type: NotifyInput["type"], message?: string | null) {
  const notice = useMemo(() => (message ? { type, title: message } : null), [type, message]);
  useNotificationNotice(id, notice, message ?? "");
}
