// Modified for Triune.
import { FileViewNotice } from "./FileViewNotice";

/** All preview formats report a partial server response through the notification feed. */
export function TruncatedBanner() {
  return (
    <FileViewNotice message="This file is too large to load fully. Editing is disabled for this truncated preview. Download the file to view or edit its full content." />
  );
}
