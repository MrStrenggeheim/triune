import { getNotificationSnapshot } from "@/lib/notifications";

export function visibleNotificationTitles() {
  return getNotificationSnapshot()
    .entries.filter((entry) => entry.visible)
    .map((entry) => entry.title);
}
