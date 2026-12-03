// Modified for Triune.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useConversations as useTestConversations,
  useConversations,
} from "@/hooks/useConversations";

vi.mock("@/hooks/useSidebarData", () => ({ useLoadedConversations: () => useTestConversations() }));
import { cleanup, renderHook, act } from "@testing-library/react";

const navigateMock = vi.fn();
// The hook consumes `useNavigate` from the routing IoC seam (@/lib/routing),
// not react-router-dom directly, so mock the seam. Mocking react-router-dom
// instead breaks because @/lib/routing imports other primitives (useParams, …)
// from it that this partial mock wouldn't provide.
vi.mock("@/lib/routing", () => ({ useNavigate: () => navigateMock }));

vi.mock("@/hooks/useConversations", () => ({ useConversations: vi.fn() }));

vi.mock("@/lib/browserNotifications", () => ({
  getNotificationPermission: vi.fn(),
  requestNotificationPermission: vi.fn(),
  showNotification: vi.fn(),
  showCompletionNotification: vi.fn(),
}));

// The native bridge is mocked so we can assert badge calls and toggle the
// "running inside the desktop shell" discriminator without a real Electron env.
vi.mock("@/lib/nativeBridge", () => ({
  isNativeShell: vi.fn(),
  isElectronShell: vi.fn().mockReturnValue(false),
  isDesktopUnlocked: vi.fn().mockResolvedValue(true),
  setBadgeCount: vi.fn().mockResolvedValue(undefined),
  // Returns an unsubscribe fn; tests that exercise native click routing
  // capture the registered callback via this mock's calls.
  onNativeNotificationActivated: vi.fn().mockReturnValue(() => {}),
  // In-app routing reuses the same navigate; tests don't assert on it,
  // but the hook calls it on mount, so it must be a no-op fn (not undefined).
  onOpenPath: vi.fn().mockReturnValue(() => {}),
}));

// The turn-end notification body is enriched by an async fetch of the agent's
// final message text. Mock it so tests don't hit the network; default to
// `undefined` so the body falls back to the generic IDLE_BODY the existing
// assertions expect. Specific tests override the resolved value.
vi.mock("@/lib/lastAssistantText", () => ({
  fetchLastAssistantText: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/completionTone", () => ({
  prepareCompletionTone: vi.fn(),
  playCompletionTone: vi.fn(
    async (canStart?: () => Promise<boolean>) => (await canStart?.()) ?? true,
  ),
}));

import type { Conversation } from "@/hooks/useConversations";
import {
  getNotificationPermission,
  requestNotificationPermission,
  showCompletionNotification,
  showNotification,
} from "@/lib/browserNotifications";
import {
  isDesktopUnlocked,
  isElectronShell,
  isNativeShell,
  onNativeNotificationActivated,
  setBadgeCount,
} from "@/lib/nativeBridge";
import { fetchLastAssistantText } from "@/lib/lastAssistantText";
import { COMPLETION_MODE_STORAGE_KEY, setCompletionMode } from "@/lib/completionPreference";
import { playCompletionTone } from "@/lib/completionTone";
import {
  resetReadStateForTests,
  markConversationSeen,
  seedReadState,
} from "@/hooks/useUnseenConversations";
import { useIdleNotifications } from "./useIdleNotifications";

const useConvMock = vi.mocked(useConversations);
const getPermMock = vi.mocked(getNotificationPermission);
const requestPermMock = vi.mocked(requestNotificationPermission);
const showMock = vi.mocked(showNotification);
const showCompletionMock = vi.mocked(showCompletionNotification);
const isNativeMock = vi.mocked(isNativeShell);
const onNativeActivatedMock = vi.mocked(onNativeNotificationActivated);
const setBadgeMock = vi.mocked(setBadgeCount);
const fetchPreviewMock = vi.mocked(fetchLastAssistantText);

/**
 * Flush pending microtasks so the async turn-end notification path (preview
 * fetch -> showNotification) resolves before assertions. The idle branch
 * fires the toast inside a resolved promise; the elicitation path is
 * synchronous and doesn't need this.
 */
async function flushPreview(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

// Turn-end notifications are now DEFERRED by a settle window (see
// IDLE_SETTLE_MS in the hook): a running→idle edge schedules a timer that only
// fires if the session stays idle. Advance past the window, then flush the
// async preview fetch, so the deferred toast resolves before assertions. Only
// setTimeout/clearTimeout are faked (below), so React's microtask-based act
// scheduling and promises stay real.
const SETTLE_MS = 10_000;
async function settle(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(SETTLE_MS);
    await Promise.resolve();
    await Promise.resolve();
  });
}

function conv(id: string, status: Conversation["status"], pendingElicitations = 0): Conversation {
  return {
    id,
    object: "conversation",
    title: id,
    created_at: 0,
    updated_at: 0,
    labels: {},
    permission_level: null,
    status,
    pending_elicitations_count: pendingElicitations,
  };
}

/** Shape a conversations list into the useConversations return value. */
function setConversations(list: Conversation[]): void {
  useConvMock.mockReturnValue({
    data: { pages: [{ data: list }] },
  } as unknown as ReturnType<typeof useConversations>);
}

/** Force the window-focus reading used by the hook (document.hasFocus). */
function setWindowFocused(focused: boolean): void {
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
}

beforeEach(() => {
  localStorage.removeItem(COMPLETION_MODE_STORAGE_KEY);
  vi.mocked(playCompletionTone).mockClear();
  // Fake only the timers the settle uses, leaving Date/microtasks/etc. real so
  // React's act scheduling and the preview promise keep working.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  navigateMock.mockReset();
  showMock.mockReset();
  showCompletionMock.mockReset().mockResolvedValue(true);
  vi.mocked(isElectronShell).mockReturnValue(false);
  vi.mocked(isDesktopUnlocked).mockReset().mockResolvedValue(true);
  requestPermMock.mockReset();
  setBadgeMock.mockClear();
  onNativeActivatedMock.mockClear();
  onNativeActivatedMock.mockReturnValue(() => {});
  fetchPreviewMock.mockReset();
  fetchPreviewMock.mockResolvedValue(undefined);
  getPermMock.mockReturnValue("granted");
  isNativeMock.mockReturnValue(false);
  // Default: window NOT focused, so attention events surface (the common
  // "user looked away" case). Focus-specific tests override this.
  setWindowFocused(false);
  setConversations([]);
  // The badge derivation reads the real last-seen baselines from the
  // in-memory read-state mirror (useUnseenConversations is intentionally
  // NOT mocked); start each test with a clean slate, and seed an empty list
  // to flip `hydrated` so markConversationSeen writes (it is gated until the
  // first seed to avoid the reload-clobber race).
  resetReadStateForTests();
  seedReadState([]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useIdleNotifications turn-end transitions", () => {
  // TRIUNE-FULL-AUDIT-70acb63bc6fe83
  it.skip("turns off completion without turning off requests for input", async () => {
    setCompletionMode("off");
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());
    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    expect(showMock).not.toHaveBeenCalled();
    expect(showCompletionMock).not.toHaveBeenCalled();
    setConversations([conv("a", "idle", 1)]);
    rerender();
    expect(showMock).toHaveBeenCalledOnce();
    expect(showMock.mock.calls[0][0].body).toBe("Agent is asking for your input.");
  });

  // TRIUNE-FULL-AUDIT-7c37eead1e5b91
  it.skip("plays the tone for a focused transcript only when the reader is away from its bottom", async () => {
    setCompletionMode("tone");
    setWindowFocused(true);
    const transcript = document.createElement("div");
    transcript.dataset.focusedTranscript = "a";
    const viewport = document.createElement("div");
    viewport.className = "transcript-hide-native-scrollbar";
    Object.defineProperties(viewport, {
      scrollHeight: { value: 500 },
      clientHeight: { value: 200 },
    });
    transcript.append(viewport);
    document.body.append(transcript);
    try {
      viewport.scrollTop = 276;
      setConversations([conv("a", "running")]);
      const { rerender } = renderHook(() => useIdleNotifications("a"));
      setConversations([conv("a", "idle")]);
      rerender();
      await settle();
      expect(playCompletionTone).not.toHaveBeenCalled();
      viewport.scrollTop = 275;
      setConversations([conv("a", "running")]);
      rerender();
      setConversations([conv("a", "idle")]);
      rerender();
      await settle();
      expect(playCompletionTone).toHaveBeenCalledOnce();
      await expect(vi.mocked(playCompletionTone).mock.results[0].value).resolves.toBe(true);
      expect(showCompletionMock).not.toHaveBeenCalled();
    } finally {
      transcript.remove();
    }
  });

  // TRIUNE-FULL-AUDIT-d90544e92bc7e3
  it.skip("issues the system alert and plays the tone when both channels are enabled", async () => {
    setCompletionMode("both");
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());
    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
    expect(playCompletionTone).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-baceec425d8e5e
  it.skip("notifies when a session goes running -> idle while not actively viewed", async () => {
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());

    setConversations([conv("a", "idle")]);
    rerender();
    await settle();

    // running -> idle on an unviewed session, once settled, fires one toast.
    expect(showCompletionMock).toHaveBeenCalledOnce();
    expect(showCompletionMock.mock.calls[0][0]).toMatchObject({
      title: "a",
      body: "Agent finished and is ready for your input.",
      tag: "omnigent:session:a",
    });
  });

  // TRIUNE-FULL-AUDIT-4e4a206ab3df23
  it.skip("uses the agent's final message text as the body when available", async () => {
    fetchPreviewMock.mockResolvedValue("Fixed the badge bug and shipped it.");
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());

    setConversations([conv("a", "idle")]);
    rerender();
    await settle();

    // The preview text replaces the generic body; fetched for this session.
    expect(fetchPreviewMock).toHaveBeenCalledWith("a");
    expect(showCompletionMock.mock.calls[0][0]).toMatchObject({
      title: "a",
      body: "Fixed the badge bug and shipped it.",
    });
  });

  // TRIUNE-FULL-AUDIT-8d15fc9423abe6
  it.skip("navigates to the conversation when the notification is clicked", async () => {
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());
    setConversations([conv("a", "idle")]);
    rerender();
    await settle();

    showCompletionMock.mock.calls[0][0].onClick?.();
    // Click routes to the session's chat page.
    expect(navigateMock).toHaveBeenCalledWith("/c/a");
    // The desktop shell can't carry the onClick closure across IPC, so the
    // same destination is also passed as a plain path for the native path.
    expect(showCompletionMock.mock.calls[0][0].navigatePath).toBe("/c/a");
  });

  it("routes to the conversation when the desktop shell reports a notification click", async () => {
    isNativeMock.mockReturnValue(true);
    setConversations([conv("a", "running")]);
    renderHook(() => useIdleNotifications());

    // The hook registers one native-activation listener; grab its callback
    // and simulate the shell delivering a clicked notification's path.
    expect(onNativeActivatedMock).toHaveBeenCalledOnce();
    const activatedCb = onNativeActivatedMock.mock.calls[0][0];
    act(() => {
      activatedCb("/c/a");
    });

    expect(navigateMock).toHaveBeenCalledWith("/c/a");
  });

  // TRIUNE-FULL-AUDIT-ab37cbb9a39db1
  it.skip("does not notify on a fresh load with already-idle sessions", () => {
    setConversations([conv("a", "idle")]);
    renderHook(() => useIdleNotifications());
    expect(showCompletionMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-9a0aad3f38e961
  it.skip("does not notify on a steady-state idle refresh", async () => {
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());
    setConversations([conv("a", "idle")]);
    rerender();
    // Let the first turn-end settle and fire, then clear it so the steady-state
    // refresh below is the only thing the assertion sees.
    await settle();
    showCompletionMock.mockClear();

    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    expect(showCompletionMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-ff43023e4c41c4
  it.skip("defers a turn-end until the settle window — not immediate", async () => {
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());

    setConversations([conv("a", "idle")]);
    rerender();
    await flushPreview();
    // Held back to confirm the agent is really done, not just between steps.
    expect(showCompletionMock).not.toHaveBeenCalled();

    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-dff34550210231
  it.skip("cancels the deferred cue when the agent resumes (a step, not the end)", async () => {
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());

    setConversations([conv("a", "idle")]); // step finished -> schedule the cue
    rerender();
    setConversations([conv("a", "running")]); // next step -> cancel it
    rerender();

    await settle();
    expect(showCompletionMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-018b6752d23fa2
  it.skip("drops a preview from a completion superseded by a newer turn", async () => {
    let resolvePreview!: (text: string) => void;
    fetchPreviewMock.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolvePreview = resolve;
      }),
    );
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());

    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    expect(fetchPreviewMock).toHaveBeenCalledOnce();
    for (const status of ["running", "idle"] as const) {
      setConversations([conv("a", status)]);
      rerender();
    }
    resolvePreview("Earlier turn");
    await flushPreview();
    expect(showCompletionMock).not.toHaveBeenCalled();
    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-789c90602490ba
  it.skip("notifies once at the end of a multi-step run, not per step", async () => {
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());

    // running -> idle -> running -> idle -> running -> idle (final idle stays).
    for (const status of ["idle", "running", "idle", "running", "idle"] as const) {
      setConversations([conv("a", status)]);
      rerender();
    }

    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
  });
});

describe("useIdleNotifications elicitation transitions", () => {
  // TRIUNE-FULL-AUDIT-5408a513e077ed
  it.skip("notifies when pending_elicitations_count increases (0 -> 1)", () => {
    setConversations([conv("a", "running", 0)]);
    const { rerender } = renderHook(() => useIdleNotifications());

    setConversations([conv("a", "running", 1)]);
    rerender();

    // A new elicitation on a running session is an "asks for input" event.
    expect(showMock).toHaveBeenCalledOnce();
    expect(showMock.mock.calls[0][0]).toMatchObject({
      title: "a",
      body: "Agent is asking for your input.",
      tag: "omnigent:session:a",
    });
  });

  // TRIUNE-FULL-AUDIT-90de6122e8be0c
  it.skip("does not notify on a fresh load with already-pending elicitations", () => {
    setConversations([conv("a", "running", 2)]);
    renderHook(() => useIdleNotifications());
    expect(showMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-30399d576146fb
  it.skip("fires a single toast when a turn ends and an elicitation arrives together", async () => {
    setConversations([conv("a", "running", 0)]);
    const { rerender } = renderHook(() => useIdleNotifications());

    // The same snapshot shows an idle edge and a pending input request.
    setConversations([conv("a", "idle", 1)]);
    rerender();

    expect(showMock).toHaveBeenCalledOnce();
    expect(showMock.mock.calls[0][0]).toMatchObject({
      body: "Agent is asking for your input.",
    });

    await settle();
    expect(showCompletionMock).not.toHaveBeenCalled();
  });
});

describe("useIdleNotifications offline-runner suppression", () => {
  // TRIUNE-FULL-AUDIT-162fbc3a8bb1c8
  it.skip("does NOT notify a transition on a session whose runner is offline (stale reconciliation)", async () => {
    // A dead-runner session flipping running -> failed is the server
    // reconciling stale state, not a real completion — the phantom beep. It
    // must not sound. (Default focus is blurred, so only the runner filter
    // is in play here.)
    setConversations([{ ...conv("a", "running"), runner_online: false }]);
    const { rerender } = renderHook(() => useIdleNotifications());
    setConversations([{ ...conv("a", "failed"), runner_online: false }]);
    rerender();
    await settle();
    expect(showCompletionMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-9370d40cfc04c1
  it.skip("DOES notify a turn end on a session with a live runner", async () => {
    setConversations([{ ...conv("a", "running"), runner_online: true }]);
    const { rerender } = renderHook(() => useIdleNotifications());
    setConversations([{ ...conv("a", "idle"), runner_online: true }]);
    rerender();
    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-e0364bfff7e95a
  it.skip("does NOT notify a new elicitation on a session whose runner is offline", () => {
    setConversations([{ ...conv("a", "running", 0), runner_online: false }]);
    const { rerender } = renderHook(() => useIdleNotifications());
    setConversations([{ ...conv("a", "running", 1), runner_online: false }]);
    rerender();
    expect(showMock).not.toHaveBeenCalled();
  });
});

describe("useIdleNotifications re-notification dedup (one beep until viewed)", () => {
  // TRIUNE-FULL-AUDIT-b8159810f42895
  it.skip.each([true, false])(
    "coalesces the next finish only after delivery (%s)",
    async (shown) => {
      showCompletionMock.mockResolvedValueOnce(shown);
      setConversations([conv("a", "running")]);
      const { rerender } = renderHook(() => useIdleNotifications());
      setConversations([conv("a", "idle")]);
      rerender();
      await settle();
      expect(showCompletionMock).toHaveBeenCalledOnce();
      showCompletionMock.mockClear();

      // Run another turn in the same unviewed session.
      setConversations([conv("a", "running")]);
      rerender();
      setConversations([conv("a", "idle")]);
      rerender();
      await settle();
      expect(showCompletionMock).toHaveBeenCalledTimes(shown ? 0 : 1);
    },
  );

  // TRIUNE-FULL-AUDIT-3696df58fa97cc
  it.skip("beeps again after the user views the session between finishes", async () => {
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications("a"));
    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
    showCompletionMock.mockClear();

    // User views 'a' (focused + active) -> clears the "already beeped" mark.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    setConversations([conv("a", "idle")]);
    rerender();

    // They step away and 'a' finishes a fresh turn -> beeps again.
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    setConversations([conv("a", "running")]);
    rerender();
    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
  });
});

describe("useIdleNotifications active-view suppression", () => {
  // TRIUNE-FULL-AUDIT-144106417b9887
  it.skip("does NOT notify a turn end for the conversation actively viewed (focused + active)", () => {
    setWindowFocused(true);
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications("a"));

    setConversations([conv("a", "idle")]);
    rerender();
    // Window focused AND viewing 'a' -> the user is looking at it; suppress.
    expect(showCompletionMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-b82971a7398248
  it.skip("DOES notify a turn end for a non-active conversation even when focused", async () => {
    setWindowFocused(true);
    setConversations([conv("a", "running"), conv("b", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications("a"));

    // 'b' finishes while the user is focused on 'a' -> still notify for 'b'.
    setConversations([conv("a", "running"), conv("b", "idle")]);
    rerender();
    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
    expect(showCompletionMock.mock.calls[0][0]).toMatchObject({ title: "b" });
  });

  // TRIUNE-FULL-AUDIT-1f9867c7174a6f
  it.skip("DOES notify the open conversation when the window is blurred", async () => {
    setWindowFocused(false);
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications("a"));

    // Viewing 'a' but window blurred -> the user isn't looking, so notify.
    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-0becc609387c97
  it.skip("can notify the open conversation after minimizing without a blur event", async () => {
    setWindowFocused(true);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications("a"));
    setConversations([conv("a", "idle")]);
    rerender();
    visibility.mockReturnValue("hidden");
    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-192647b5ddd4fa
  it.skip("suppresses the active session via a focus event even when document.hasFocus() misreports", async () => {
    // Reproduces the Electron quirk: document.hasFocus() reports the focused
    // window as unfocused. A real `focus` event is the source of truth and must
    // still suppress the actively-viewed session.
    setWindowFocused(false); // hasFocus() lies -> false, seeding the ref false
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications("a"));

    // The window is genuinely focused; the focus event says so.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    expect(showCompletionMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-5003018af61919
  it.skip("suppresses the active session while the user is typing in it (keydown), despite hasFocus() misreporting", async () => {
    // "I am looking or typing on it": a keystroke means our window is focused,
    // so the chat being typed in must not ping even if hasFocus() says false.
    setWindowFocused(false);
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications("a"));

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "h" }));
    });

    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    expect(showCompletionMock).not.toHaveBeenCalled();
  });
});

describe("useIdleNotifications badge (native shell)", () => {
  beforeEach(() => {
    isNativeMock.mockReturnValue(true);
  });

  /**
   * Conversation with an unseen-activity baseline: the user last had it
   * open at t=50 (persisted via the real `markConversationSeen`) and the
   * session has activity at t=100 — exactly the state that lights the
   * sidebar's unread dot.
   */
  function unseenConv(id: string, status: Conversation["status"] = "idle"): Conversation {
    markConversationSeen(id, 50);
    return { ...conv(id, status), updated_at: 100 };
  }

  // TRIUNE-FULL-AUDIT-960e36004055dd
  it.skip("counts already-unread sessions on the first data tick (no live transition)", () => {
    // The session finished while the app was closed: its activity postdates
    // the persisted last-seen baseline, but THIS window never observed the
    // running -> idle transition. The badge must still count it — this is
    // the core fix (the old transition-based badge read 0 here).
    setConversations([unseenConv("a")]);
    renderHook(() => useIdleNotifications());

    expect(setBadgeMock).toHaveBeenCalledWith(1, expect.objectContaining({ navigatePath: "/c/a" }));
  });

  // TRIUNE-FULL-AUDIT-2d8e30168b0105
  it.skip("sends 0 on the first computation when nothing is unread", () => {
    // The Electron main process keeps a per-window badge count that
    // survives reloads. The first computation must send even when the
    // count is 0, or a pre-reload badge sticks stale forever.
    setConversations([conv("a", "idle")]);
    renderHook(() => useIdleNotifications());

    expect(setBadgeMock).toHaveBeenCalledWith(0);
  });

  // TRIUNE-FULL-AUDIT-d1eb351e472a9c
  it.skip("sends nothing while the conversations query is still loading", () => {
    useConvMock.mockReturnValue({ data: undefined } as ReturnType<typeof useConversations>);
    const { rerender } = renderHook(() => useIdleNotifications());
    // No data yet -> no badge computation (a transient 0 would flicker a
    // legitimate pre-reload badge before the list arrives).
    expect(setBadgeMock).not.toHaveBeenCalled();

    setConversations([unseenConv("a")]);
    rerender();
    // First resolved fetch computes and sends the real count.
    expect(setBadgeMock).toHaveBeenCalledWith(1, expect.objectContaining({ navigatePath: "/c/a" }));
  });

  // TRIUNE-FULL-AUDIT-f0cc86492a777c
  it.skip("counts sessions awaiting input (pending elicitations)", () => {
    // Awaiting-input sessions badge even without an unseen baseline: the
    // agent is blocked on the user, which the sidebar flags too.
    setConversations([conv("a", "running", 1)]);
    renderHook(() => useIdleNotifications());

    expect(setBadgeMock).toHaveBeenCalledWith(1, expect.objectContaining({ navigatePath: "/c/a" }));
  });

  // TRIUNE-FULL-AUDIT-8e09e199cba479
  it.skip("updates the badge when a watched session's turn ends", () => {
    markConversationSeen("a", 50);
    // Still running: updated_at past the baseline doesn't count yet
    // (isConversationUnseen ignores running sessions).
    setConversations([{ ...conv("a", "running"), updated_at: 100 }]);
    const { rerender } = renderHook(() => useIdleNotifications());
    expect(setBadgeMock).toHaveBeenLastCalledWith(0);

    setConversations([{ ...conv("a", "idle"), updated_at: 100 }]);
    rerender();
    // The turn ended -> the session is now unseen -> badge 1.
    expect(setBadgeMock).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ navigatePath: "/c/a" }),
    );
  });

  // TRIUNE-FULL-AUDIT-e2b8b7ddc1457b
  it.skip("does not resend an unchanged count", () => {
    setConversations([unseenConv("a")]);
    const { rerender } = renderHook(() => useIdleNotifications());
    expect(setBadgeMock).toHaveBeenCalledWith(1, expect.objectContaining({ navigatePath: "/c/a" }));
    setBadgeMock.mockClear();

    // Same unread state on the next tick (fresh data object, same content)
    // -> the lastSent gate suppresses a redundant IPC send.
    setConversations([unseenConv("a")]);
    rerender();
    expect(setBadgeMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-290e43a46faf56
  it.skip("clears a session from the badge once it's marked seen", () => {
    setConversations([unseenConv("a")]);
    const { rerender } = renderHook(() => useIdleNotifications());
    expect(setBadgeMock).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ navigatePath: "/c/a" }),
    );

    // The user viewed the session (ChatPage's useMarkConversationSeen
    // advances the baseline past updated_at); the next data tick must drop
    // it from the count.
    markConversationSeen("a", 200);
    setConversations([{ ...conv("a", "idle"), updated_at: 100 }]);
    rerender();
    expect(setBadgeMock).toHaveBeenLastCalledWith(0);
  });

  // TRIUNE-FULL-AUDIT-2bf2dbd615926b
  it.skip("suppresses the actively-viewed session while the window is focused", () => {
    setWindowFocused(true);
    // 'a' is unseen by the baseline, but the user is looking right at it.
    setConversations([unseenConv("a")]);
    renderHook(() => useIdleNotifications("a"));

    expect(setBadgeMock).toHaveBeenCalledWith(0);
  });

  // TRIUNE-FULL-AUDIT-7d1ae4274b2afc
  it.skip("counts the open session when the window is blurred", () => {
    setWindowFocused(false);
    setConversations([unseenConv("a")]);
    renderHook(() => useIdleNotifications("a"));

    // Viewing 'a' but blurred -> the user isn't looking, so it counts.
    expect(setBadgeMock).toHaveBeenCalledWith(1, expect.objectContaining({ navigatePath: "/c/a" }));
  });

  // TRIUNE-FULL-AUDIT-d2b96a40671281
  it.skip("clears the badge when the window regains focus on the open conversation", () => {
    setWindowFocused(false);
    setConversations([unseenConv("a")]);
    renderHook(() => useIdleNotifications("a"));
    // Precondition: 'a' is unread (badge 1).
    expect(setBadgeMock).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ navigatePath: "/c/a" }),
    );
    setBadgeMock.mockClear();

    // User refocuses the window while 'a' is the active conversation.
    setWindowFocused(true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    // Focusing on the open conversation marks it read -> badge clears to 0.
    expect(setBadgeMock).toHaveBeenCalledWith(0);
  });

  // TRIUNE-FULL-AUDIT-aa02de2f0dfc93
  it.skip("keeps other unread sessions when focusing clears only the active one", () => {
    setWindowFocused(false);
    setConversations([unseenConv("a"), unseenConv("b")]);
    renderHook(() => useIdleNotifications("a"));
    // Both unread (finished, none awaiting) -> badge 2, routed to the list.
    expect(setBadgeMock).toHaveBeenLastCalledWith(
      2,
      expect.objectContaining({ navigatePath: "/?sidebar=open" }),
    );
    setBadgeMock.mockClear();

    setWindowFocused(true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    // Focusing on 'a' suppresses only 'a'; 'b' remains unread -> badge 1.
    expect(setBadgeMock).toHaveBeenCalledWith(1, expect.objectContaining({ navigatePath: "/c/b" }));
  });

  // TRIUNE-FULL-AUDIT-49facd38352399
  it.skip("makes the single-session badge actionable + descriptive", () => {
    // The one waiting session becomes a tap-to-open, labelled notification —
    // not a dead "1 pending" toast.
    setConversations([unseenConv("a")]);
    renderHook(() => useIdleNotifications());

    // Title stays unset (shell -> app name) so it doesn't clone the per-session
    // toast; the body names the session.
    expect(setBadgeMock).toHaveBeenCalledWith(1, {
      navigatePath: "/c/a",
      body: "a needs your attention",
    });
  });

  // TRIUNE-FULL-AUDIT-19e65b16b5d08c
  it.skip("routes a multi-session badge to the session list when none await input", () => {
    // Both merely finished (unseen activity, no pending prompt) -> the inbox
    // would read "Nothing waiting on you", so route to the session list;
    // ?sidebar=open makes phone-width shells actually show it.
    setConversations([unseenConv("a"), unseenConv("b")]);
    renderHook(() => useIdleNotifications());

    expect(setBadgeMock).toHaveBeenCalledWith(2, {
      navigatePath: "/?sidebar=open",
      body: "2 sessions need your attention",
    });
  });

  // TRIUNE-FULL-AUDIT-9ae7548ba41a9b
  it.skip("routes a multi-session badge to the inbox when a session awaits input", () => {
    // 'a' has a pending prompt, so /inbox will actually list something.
    setConversations([conv("a", "running", 1), unseenConv("b")]);
    renderHook(() => useIdleNotifications());

    expect(setBadgeMock).toHaveBeenCalledWith(2, {
      navigatePath: "/inbox",
      body: "2 sessions need your attention",
    });
  });
});

describe("useIdleNotifications gating", () => {
  // TRIUNE-FULL-AUDIT-6c5696bbcaab60
  it.skip("checks the desktop lock at delivery and keeps input alerts independent", async () => {
    isNativeMock.mockReturnValue(true);
    vi.mocked(isElectronShell).mockReturnValue(true);
    const lock = vi.mocked(isDesktopUnlocked).mockResolvedValue(false);
    setConversations([conv("a", "running"), conv("b", "idle")]);
    const { rerender } = renderHook(() => useIdleNotifications());

    setConversations([conv("a", "idle"), conv("b", "idle", 1)]);
    rerender();
    expect(lock).not.toHaveBeenCalled();
    expect(showMock).toHaveBeenCalledOnce();
    await settle();
    expect(lock).toHaveBeenCalledOnce();
    expect(showCompletionMock).not.toHaveBeenCalled();

    lock.mockResolvedValue(true);
    setConversations([conv("a", "running"), conv("b", "idle", 1)]);
    rerender();
    setConversations([conv("a", "idle"), conv("b", "idle", 1)]);
    rerender();
    await settle();
    expect(showCompletionMock).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-c8ff7f76c76fbb
  it.skip("does not notify when web permission is not granted (browser)", () => {
    isNativeMock.mockReturnValue(false);
    getPermMock.mockReturnValue("default");
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());
    setConversations([conv("a", "idle")]);
    rerender();
    // No grant in a plain browser -> no toast.
    expect(showCompletionMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-3dce1b6b61bf78
  it.skip("notifies under the desktop shell even when web permission is not granted", async () => {
    isNativeMock.mockReturnValue(true);
    getPermMock.mockReturnValue("default");
    setConversations([conv("a", "running")]);
    const { rerender } = renderHook(() => useIdleNotifications());
    setConversations([conv("a", "idle")]);
    rerender();
    await settle();
    // Native shell manages permission downstream, so the web grant gate is
    // bypassed and the toast still fires.
    expect(showCompletionMock).toHaveBeenCalledOnce();
  });
});

describe("useIdleNotifications lazy permission request", () => {
  // TRIUNE-FULL-AUDIT-b450d52e1ac612
  it.skip("requests permission on the first user gesture when permission is default", () => {
    getPermMock.mockReturnValue("default");
    renderHook(() => useIdleNotifications());

    act(() => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    expect(requestPermMock).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-ce480efa2e51cb
  it.skip("does not request permission when already granted or denied", () => {
    getPermMock.mockReturnValue("granted");
    renderHook(() => useIdleNotifications());
    act(() => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    expect(requestPermMock).not.toHaveBeenCalled();
  });
});

// TRIUNE-FULL-AUDIT-08cc298f1ad93c
it.skip("cancels a deferred notification when its scope leaves the loaded rows", async () => {
  setConversations([conv("shared", "running")]);
  const { rerender } = renderHook(() => useIdleNotifications());
  setConversations([conv("shared", "idle")]);
  rerender();
  setConversations([]);
  rerender();
  await settle();
  expect(showCompletionMock).not.toHaveBeenCalled();
  expect(fetchPreviewMock).not.toHaveBeenCalled();
  expect(setBadgeMock).toHaveBeenLastCalledWith(0);
});
