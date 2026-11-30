// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
const delivering = new Set();

async function displayFor(completionId) {
  const endpoint = new URL(
    `v1/completion-notifications/completions/${encodeURIComponent(completionId)}/display`,
    self.registration.scope,
  );
  try {
    const response = await self.fetch(endpoint, {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
    });
    if (response.ok) return await response.json();
  } catch {
    // An offline or signed-out installation can only open its home page.
  }
  return null;
}

self.addEventListener("push", (event) => {
  let completionId;
  try {
    completionId = event.data?.json()?.completion_id;
  } catch {
    return;
  }
  if (typeof completionId !== "string" || !/^[\w-]{1,128}$/.test(completionId)) return;
  if (delivering.has(completionId)) return;
  delivering.add(completionId);
  event.waitUntil(
    (async () => {
      const tag = `completion:${completionId}`;
      if ((await self.registration.getNotifications({ tag })).length) return;
      await self.registration.showNotification("Triune", {
        body: "A chat finished.",
        icon: new URL("pwa-192.png", self.registration.scope).href,
        badge: new URL("pwa-192.png", self.registration.scope).href,
        tag,
        data: { completionId },
      });
    })().finally(() => delivering.delete(completionId)),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const scope = self.registration.scope;
      const { completionId, navigatePath } = event.notification.data ?? {};
      const display = completionId ? await displayFor(completionId) : null;
      const path = display?.session_id
        ? `/c/${encodeURIComponent(display.session_id)}`
        : navigatePath;
      const target =
        typeof path === "string" && /^\/c\/[\w-]+$/.test(path)
          ? new URL(path.slice(1), scope).href
          : scope;
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const client = windows.find((candidate) => candidate.url.startsWith(scope));
      if (client) {
        const opened = client.url === target ? client : await client.navigate(target);
        if (opened) return opened.focus();
      }
      return self.clients.openWindow(target);
    })(),
  );
});
