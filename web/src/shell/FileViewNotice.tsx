import { useContext, useId, useMemo } from "react";
import { useNotificationNotice } from "@/hooks/useNotificationNotice";
import { FileSelectionContext } from "./FileSelectionMenu";

/** Publishes a mounted file view's state without taking space from its content. */
export function FileViewNotice({
  message,
  path,
  type = "warning",
}: {
  message: string;
  path?: string;
  type?: "warning" | "info" | "error";
}) {
  const id = useId();
  const file = useContext(FileSelectionContext);
  const description = path ?? file?.path;
  const notice = useMemo(
    () => ({ type, title: message, description }),
    [type, message, description],
  );
  useNotificationNotice(`file-view:${id}`, notice, message);
  return null;
}
