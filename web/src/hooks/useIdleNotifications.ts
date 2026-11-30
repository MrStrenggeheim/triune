// Modified for Triune.
import { useLoadedConversations } from "@/hooks/useSidebarData";
// Surfaces "a session needs your attention" as OS notifications and a
// dock/taskbar badge. Rides the existing conversations poll (no new backend
// signal).
//
// Notifications fire on two "attention" TRANSITIONS, diffed against the
// previous snapshot:
//   * a turn finishing — status `running` -> `idle`/`failed`
//   * a new elicitation — `pending_elicitations_count` increased (the agent
//     is asking the user for input)
//
// A turn-end is DEFERRED by a short settle window. Agents that work in steps
// emit a `running` -> `idle` edge per step and then resume, so each step would
// otherwise look like "finished." We wait `IDLE_SETTLE_MS` and only notify if
// the session is STILL idle then — a next step (status back to `running`)
// cancels the pending cue, so a multi-step task notifies once at the end
// instead of once per step. A new elicitation ("needs response") is exempt and
// surfaced immediately: it's a stable waiting-on-you state, not a step edge.
//
// The dock badge is NOT transition-based: it's recomputed from the full
// conversation list every tick using the same persistent definition as the
// sidebar — sessions with unseen activity (`isConversationUnseen`, backed by
// the localStorage last-seen baseline) plus sessions awaiting input (pending
// elicitations). That keeps it correct across reloads and counts sessions
// that finished while the app was closed. A session is suppressed only while
// the user is actively viewing it: the window is focused AND it's the open
// conversation. System alerts use the same rule. A completion tone can also
// play in the focused conversation when the reader is away from the bottom.
//
// System notifications are the default completion setting. In a plain
// browser the Web Notifications API still requires a permission grant, so we
// request it once, lazily, off the first genuine user gesture (prompting on
// load gets downgraded to Chrome's "quiet UI" and silently never appears).
// Granting permission is the opt-in; denying it is respected and never
// re-prompted. Under the Electron desktop shell the OS notification path
// manages permission, so that gate doesn't apply.

import { useEffect, useRef } from "react";
import { useNavigate } from "@/lib/routing";
import { getCurrentUserId } from "@/lib/identity";
import type { Conversation } from "@/hooks/useConversations";
import {
  getNotificationPermission,
  requestNotificationPermission,
  showNotification,
} from "@/lib/browserNotifications";
import {
  type BadgeActivation,
  isNativeShell,
  onNativeNotificationActivated,
  onOpenPath,
  setBadgeCount,
} from "@/lib/nativeBridge";
import {
  COMPLETION_MODE_EVENT,
  COMPLETION_MODE_STORAGE_KEY,
  completionChannelEnabled,
  getCompletionMode,
} from "@/lib/completionPreference";
import { prepareCompletionTone } from "@/lib/completionTone";
import { deliverCompletion } from "@/lib/deliverCompletion";
import { routeSettledCompletion } from "@/lib/completionRouting";
import { saveCompletionMode } from "@/lib/pushSubscription";
import { sessionUpdatesSocket } from "@/lib/sessionUpdatesSocket";
import {
  buildElicitationMap,
  buildStatusMap,
  computeUnreadBadgeIds,
  type ConversationStatus,
  detectIdleTransitions,
  detectNewElicitations,
} from "@/lib/idleTransitions";
import { isConversationUnseen, useUnseenTick } from "@/hooks/useUnseenConversations";
import { conversationDisplayLabel } from "@/shell/sidebarNav";

const IDLE_BODY = "Agent finished and is ready for your input.";
const ELICITATION_BODY = "Agent is asking for your input.";

// How long a session must stay idle after a turn ends before it's treated as
// "actually done" and notified — long enough that an imminent next step (the
// agent resuming to `running`) cancels the cue, so step-by-step agents don't
// fire a notification per step.
const IDLE_SETTLE_MS = 10_000;

/**
 * Attach a one-shot listener that requests notification permission on the
 * first user gesture, then removes itself. Only prompts when the grant is
 * still `default` (never re-asks after grant or denial).
 */
function useLazyPermissionRequest(): void {
  useEffect(() => {
    if (getNotificationPermission() !== "default") return;
    const handler = () => {
      void requestNotificationPermission();
    };
    // `once` auto-removes the listener after it fires the first time.
    window.addEventListener("pointerdown", handler, { once: true });
    window.addEventListener("keydown", handler, { once: true });
    return () => {
      window.removeEventListener("pointerdown", handler);
      window.removeEventListener("keydown", handler);
    };
  }, []);
}

/** True when the app window currently has focus (SSR-safe default true). */
function isWindowFocused(): boolean {
  if (typeof document === "undefined") return true;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

function canSettleCompletion(conversation: Conversation): boolean {
  return (
    !conversation.archived &&
    conversation.runner_online !== false &&
    (conversation.status === "idle" || conversation.status === "failed") &&
    !conversation.pending_elicitations_count
  );
}

/**
 * Watch the conversations list for sessions that need attention and surface
 * them as OS notifications plus a dock/taskbar badge. Mount once, app-wide.
 *
 * Surfaces a turn finishing (`running` → `idle`/`failed`) and a new
 * elicitation. The previous-snapshot refs seed from the first observed
 * value, so sessions already idle at load never fire — only a fresh
 * transition observed by this client does.
 *
 * The badge reflects the number of unread sessions — the same definition the
 * sidebar uses: sessions with unseen activity since the user last had them
 * open (`isConversationUnseen`) plus sessions awaiting input (pending
 * elicitations). It's recomputed from the conversation list every tick (no
 * accumulated state), so it survives reloads and counts sessions that
 * finished while the app was closed. The actively-viewed session is cleared
 * the moment the user views it.
 *
 * :param activeConversationId: The conversation currently open in the UI, or
 *   undefined on a non-chat route, e.g. ``"conv_abc123"``. Used to suppress
 *   the notification/badge for the session the user is actively viewing.
 */
export function useIdleNotifications(activeConversationId?: string): void {
  const navigate = useNavigate();
  const { data } = useLoadedConversations();
  const prevStatus = useRef<Map<string, ConversationStatus>>(new Map());
  const prevElicitations = useRef<Map<string, number>>(new Map());
  // Last badge state sent to the shell, as a `count|navigatePath|title|body` key.
  // `null` (nothing sent yet) makes the FIRST computation send unconditionally —
  // including 0 — so a badge left over in the Electron main process from before
  // a reload (it keeps a per-window count that survives in-window navigations)
  // is corrected instead of sticking stale. Keying on the full activation
  // (target + title + body), not just the count, re-sends when the single unread
  // session changes — or is renamed — even if the count holds, so the Android
  // badge notification's tap target and text stay current.
  const lastSentBadge = useRef<string | null>(null);
  // Latest conversation list, so the focus listener (mounted once) can
  // recompute the badge without re-subscribing on data changes. `null` until
  // the first fetch resolves — the badge is never computed from a
  // still-loading list, so a reload doesn't flash the stale count to 0
  // before correcting it.
  const latestConversations = useRef<Conversation[] | null>(null);
  // Deferred turn-end notifications, keyed by conversation id. A `running` →
  // `idle` edge schedules one; the session resuming (`running` again) clears it
  // before it fires, so only a settled idle — the real end — notifies.
  const idleNotifyTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // Coalesce system banners until the user views the session again or it
  // leaves the list. Tone mode evaluates each settled completion separately.
  const notifiedSessions = useRef<Set<string>>(new Set());

  useLazyPermissionRequest();

  // Keep `activeConversationId` readable from the focus listener (mounted once)
  // without re-subscribing on every navigation.
  const activeIdRef = useRef<string | undefined>(activeConversationId);
  activeIdRef.current = activeConversationId;

  // Keep the latest `navigate` readable from the once-mounted native-click
  // listener below without re-subscribing whenever the router identity changes.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  // Window focus, tracked from the authoritative DOM focus/blur events (and any
  // pointer/key interaction, which implies our window has focus) instead of a
  // polled `document.hasFocus()`. In the Electron shell `document.hasFocus()`
  // can report the focused window as unfocused, which defeated the "focused +
  // open conversation → suppress" rule and let the session you were actively
  // viewing fire a notification (silent before this feature; audible once a
  // sound was added). Seeded from `isWindowFocused()`; corrected by the
  // listeners in the effect below.
  const windowFocusedRef = useRef<boolean>(isWindowFocused());

  useEffect(() => {
    let mounted = true;
    let registration: Promise<void> | undefined;
    const enroll = () => {
      if (sessionUpdatesSocket.supportsCompletionNotifications) {
        registration = saveCompletionMode(getCompletionMode());
        void registration.catch((error) => console.warn("[completion] Device sync failed", error));
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === COMPLETION_MODE_STORAGE_KEY) enroll();
    };
    enroll();
    const unsubscribe = sessionUpdatesSocket.subscribe((frame) => {
      if (frame.type === "capabilities") {
        enroll();
        return;
      }
      if (frame.type !== "completion.notification") return;
      const id = frame.session_id;
      const current = () => {
        const row = latestConversations.current?.find((conversation) => conversation.id === id);
        return mounted && (!row || canSettleCompletion(row));
      };
      const focused = () =>
        document.visibilityState !== "hidden" &&
        windowFocusedRef.current &&
        activeIdRef.current === id;
      void registration?.then(
        () => {
          if (!current()) return;
          return routeSettledCompletion(frame.completion_id, async (leaseValid) => {
            const row = latestConversations.current?.find((conversation) => conversation.id === id);
            return deliverCompletion({
              sessionId: id,
              notification: notificationParams(
                row ?? { id, title: "Chat completed", labels: {} },
                IDLE_BODY,
                navigateRef.current,
              ),
              isFocused: focused,
              isCurrent: () => current() && leaseValid(),
            });
          });
        },
        () => {},
      );
    });
    window.addEventListener(COMPLETION_MODE_EVENT, enroll);
    window.addEventListener("storage", onStorage);
    return () => {
      mounted = false;
      unsubscribe();
      window.removeEventListener(COMPLETION_MODE_EVENT, enroll);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  // Desktop shell only: clicking an OS notification can't run the web
  // `onClick` closure (it never crosses the IPC boundary), so the shell sends
  // back the notification's in-app path and we route to it here — making a
  // native toast click open its conversation, matching the browser path.
  useEffect(() => {
    return onNativeNotificationActivated((path) => navigateRef.current(path));
    // navigateRef is stable; the listener is mounted once for the app's life.
  }, []);

  // Desktop shell only: native menu actions and same-server deep links send a
  // basename-less in-app path here, so route it with the same navigate used for
  // notification clicks. The router rebases it under the current mount.
  useEffect(() => {
    return onOpenPath((path) => navigateRef.current(path));
  }, []);

  // Clear any deferred turn-end timers on unmount so a pending cue can't fire
  // into a torn-down tree.
  useEffect(() => {
    const timers = idleNotifyTimers.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Send the badge count (with an Android tap target + descriptive text) when
  // it differs from the last one sent. No-op in a plain browser (`setBadgeCount`
  // is inert outside a native shell).
  const pushBadge = (ids: Set<string>, conversations: Conversation[]) => {
    const count = ids.size;
    const activation = badgeActivationFor(ids, conversations);
    const key = `${count}|${activation?.navigatePath ?? ""}|${activation?.title ?? ""}|${activation?.body ?? ""}`;
    if (key === lastSentBadge.current) return;
    lastSentBadge.current = key;
    // Omit the second arg when there's nothing unread, so shells expecting the
    // bare-count call (and its tests) keep matching.
    if (activation) void setBadgeCount(count, activation);
    else void setBadgeCount(count);
  };

  // Refocusing the window (focused on the open conversation) marks that
  // conversation read: recompute from the latest list with windowFocused
  // true, which drops the actively-viewed id from the count. The persistent
  // last-seen baseline is advanced by ChatPage's `useMarkConversationSeen`,
  // so the next data tick agrees with this immediate recompute.
  useEffect(() => {
    const onFocus = () => {
      windowFocusedRef.current = true;
      const convs = latestConversations.current;
      if (convs === null) return;
      const next = computeUnreadBadgeIds(convs, activeIdRef.current, true, isConversationUnseen);
      pushBadge(next, convs);
    };
    const onBlur = () => {
      windowFocusedRef.current = false;
    };
    // Interacting with the page means our window is focused — a backstop for
    // when it loaded already-focused (no `focus` event fires to seed the ref)
    // or when `document.hasFocus()` seeded it wrong.
    const onInteract = () => {
      windowFocusedRef.current = true;
      if (completionChannelEnabled(getCompletionMode(), "tone")) prepareCompletionTone();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerdown", onInteract);
    window.addEventListener("keydown", onInteract);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerdown", onInteract);
      window.removeEventListener("keydown", onInteract);
    };
    // pushBadge only touches refs, so the once-mounted listener stays fresh.
  }, []);

  // Marking a row read/unread in the sidebar rewrites the last-seen map;
  // recompute the dock badge from the current list so it agrees with the
  // dot immediately, without waiting for the next conversations poll.
  const unseenTick = useUnseenTick();
  useEffect(() => {
    const convs = latestConversations.current;
    if (convs === null) return;
    const next = computeUnreadBadgeIds(
      convs,
      activeIdRef.current,
      windowFocusedRef.current,
      isConversationUnseen,
    );
    pushBadge(next, convs);
    // pushBadge and the focus state are refs; rerun only when the map changes.
  }, [unseenTick]);

  useEffect(() => {
    // Still loading — don't compute a badge from an absent list (and don't
    // bump lastSentBadge), so the first real computation below sends
    // unconditionally.
    if (data === undefined) return;
    const conversations = data.pages.flatMap((page) => page.data);
    latestConversations.current = conversations;

    // Badge first, before the empty-list bail below: an empty list must
    // still send 0 so a stale nonzero badge clears.
    const unread = computeUnreadBadgeIds(
      conversations,
      activeConversationId,
      windowFocusedRef.current,
      isConversationUnseen,
    );
    pushBadge(unread, conversations);

    const idle = detectIdleTransitions(prevStatus.current, conversations);
    const newElicitations = detectNewElicitations(prevElicitations.current, conversations);
    prevStatus.current = buildStatusMap(conversations);
    prevElicitations.current = buildElicitationMap(conversations);

    const windowFocused = windowFocusedRef.current;
    const isCompletionViewed = (id: string) =>
      document.visibilityState !== "hidden" &&
      windowFocusedRef.current &&
      id === activeIdRef.current;
    const grantedOrNative = isNativeShell() || getNotificationPermission() === "granted";
    const timers = idleNotifyTimers.current;
    const rowsById = new Map(conversations.map((conversation) => [conversation.id, conversation]));
    // Cancel on resume, input request, or departure from the eligible scope,
    // including while a preview or desktop lock check is in flight.
    for (const [id, timer] of timers) {
      const row = rowsById.get(id);
      if (!row || !canSettleCompletion(row)) {
        clearTimeout(timer);
        timers.delete(id);
      }
    }

    // Clear the "already beeped" mark for a session the user is now viewing
    // (they've dealt with it) or that dropped off the list, so a later finish
    // is allowed to beep again.
    for (const id of notifiedSessions.current) {
      if (!rowsById.has(id) || isCompletionViewed(id)) {
        notifiedSessions.current.delete(id);
      }
    }

    for (const conversation of idle) {
      const id = conversation.id;
      if (!canSettleCompletion(conversation)) continue;
      const timer = setTimeout(async () => {
        const current = () => timers.get(id) === timer;
        try {
          if (
            sessionUpdatesSocket.supportsCompletionNotifications &&
            (!conversation.owner || conversation.owner === getCurrentUserId())
          )
            return;
          const outcome = await deliverCompletion({
            sessionId: id,
            notification: notificationParams(conversation, IDLE_BODY, navigateRef.current),
            isFocused: () => isCompletionViewed(id),
            isCurrent: current,
            alreadyNotified: getCompletionMode() === "system" && notifiedSessions.current.has(id),
            allowOlderShell: true,
          });
          if (outcome === "notified" && current() && !isCompletionViewed(id)) {
            notifiedSessions.current.add(id);
          }
        } finally {
          if (timers.get(id) === timer) timers.delete(id);
        }
      }, IDLE_SETTLE_MS);
      timers.set(id, timer);
    }
    for (const conversation of newElicitations) {
      if (
        grantedOrNative &&
        conversation.runner_online !== false &&
        !(windowFocused && conversation.id === activeConversationId)
      )
        showNotification(notificationParams(conversation, ELICITATION_BODY, navigate));
    }
  }, [data, navigate, activeConversationId]);
}

/**
 * Build the badge notification's tap target + descriptive text from the set of
 * unread session ids. One unread session → open it; several → open the inbox
 * when any awaits input, else the session list. `undefined` when nothing is
 * unread — the badge clears and there's no notification to make actionable.
 *
 * The title is left unset (the shell falls back to the app name) so this ambient
 * count summary stays visually distinct from the per-session event toast — which
 * titles itself with the session label — instead of looking like a duplicate
 * when both fire for the same finished session; the body carries the detail.
 *
 * Only the Android shell renders the badge as a tappable notification and reads
 * these fields; Electron/iOS paint a real icon badge and ignore them.
 */
function badgeActivationFor(
  ids: Set<string>,
  conversations: Conversation[],
): BadgeActivation | undefined {
  if (ids.size === 0) return undefined;
  if (ids.size === 1) {
    const [id] = ids;
    const conversation = conversations.find((c) => c.id === id);
    const label = conversation ? conversationDisplayLabel(conversation) : "A session";
    return { navigatePath: `/c/${id}`, body: `${label} needs your attention` };
  }
  // `/inbox` lists only sessions awaiting input, so route there only when at
  // least one counted session actually has a pending prompt; a batch that just
  // finished (unseen activity, no prompt) would otherwise land on an inbox that
  // reads "Nothing waiting on you". Fall back to the session list —
  // ?sidebar=open so phone-width shells (sidebar closed by default) actually
  // show it instead of a bare composer (see AppShell).
  const anyAwaiting = conversations.some(
    (c) => ids.has(c.id) && (c.pending_elicitations_count ?? 0) > 0,
  );
  return {
    navigatePath: anyAwaiting ? "/inbox" : "/?sidebar=open",
    body: `${ids.size} sessions need your attention`,
  };
}

/** Build a session alert whose click opens the chat. */
function notificationParams(
  conversation: Pick<Conversation, "id" | "title" | "labels">,
  body: string,
  navigate: ReturnType<typeof useNavigate>,
) {
  const path = `/c/${conversation.id}`;
  return {
    title: conversationDisplayLabel(conversation),
    body,
    // Tag by id so a later update for the same session replaces its
    // toast instead of stacking duplicates.
    tag: `omnigent:session:${conversation.id}`,
    // Browser path: run navigation directly on click. Desktop shell path:
    // `navigatePath` is forwarded over IPC and routed on click instead, since
    // this closure can't cross the process boundary.
    onClick: () => navigate(path),
    navigatePath: path,
  };
}
