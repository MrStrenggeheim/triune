// Modified for Triune.
import type * as UseUnseenConversationsModule from "./useUnseenConversations";

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// `authenticatedFetch` is mocked so we can assert the read-state PUT
// round-trips without a server (the read path is the conversation list, fed
// directly via seedReadState). Declared via vi.hoisted so the (hoisted)
// vi.mock factory can reference it.
const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("@/lib/identity", () => ({ authenticatedFetch: authFetch }));

type Mod = typeof UseUnseenConversationsModule;

/**
 * The module keeps its read-state mirror in module-level singletons
 * (lastSeenMap / explicitlyUnread / seeded / hydrated), so each test
 * re-imports a fresh copy to reset that state. The mirror is also
 * localStorage-durable by design (dots survive reloads), so a fresh
 * *browser* additionally means clearing storage before the module
 * hydrates — tests that want the durability keep storage intact and
 * re-import via {@link reloadKeepingStorage}. PUTs resolve 204.
 */
async function loadFresh(): Promise<Mod> {
  localStorage.clear();
  return reloadKeepingStorage();
}

/** Re-import the module WITHOUT clearing storage (simulates a reload). */
async function reloadKeepingStorage(): Promise<Mod> {
  vi.resetModules();
  authFetch.mockReset();
  authFetch.mockResolvedValue({ ok: true, status: 204, json: async () => ({}) });
  return import("./useUnseenConversations");
}

/** The body of the most recent PUT, or undefined if none. */
function lastPutBody(): { last_seen: number; unread: boolean } | undefined {
  for (let i = authFetch.mock.calls.length - 1; i >= 0; i--) {
    const [, init] = authFetch.mock.calls[i] as [string, { method?: string; body?: string }];
    if (init?.method === "PUT" && init.body) return JSON.parse(init.body);
  }
  return undefined;
}

function putCount(): number {
  return authFetch.mock.calls.filter(([, i]) => (i as { method?: string })?.method === "PUT")
    .length;
}

function setWindowFocused(focused: boolean): void {
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("seedReadState", () => {
  // TRIUNE-FULL-AUDIT-0d654ec31f2087
  it.skip("seeds baselines and unread flags from the conversation list", async () => {
    const mod = await loadFresh();
    mod.seedReadState([
      { id: "conv-1", viewer_last_seen: 1_000 },
      { id: "conv-2", viewer_unread: true },
    ]);

    expect(mod.isConversationUnseen("conv-1", 2_000, "idle")).toBe(true); // 2000 > 1000
    expect(mod.isConversationUnseen("conv-1", 500, "idle")).toBe(false); // 500 < 1000
    expect(mod.isExplicitlyUnread("conv-2")).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-a5c29e4b555c83
  it.skip("seeds a session only once — a later list value can't clobber a local write", async () => {
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 1_000 }]);
    // User marks it unread locally (optimistic).
    mod.markConversationUnread("conv-1", 5_000);
    expect(mod.isExplicitlyUnread("conv-1")).toBe(true);

    // A stale poll arrives still showing it as seen — must be ignored.
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 1_000, viewer_unread: false }]);
    expect(mod.isExplicitlyUnread("conv-1")).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-b5a3d414ca179c
  it.skip("keeps the mark-seen gate closed while the list is still loading (undefined)", async () => {
    // useSeedReadState(undefined) — the query hasn't loaded — must NOT flip
    // `hydrated`, or an automatic mark-seen on a deep-link/reload would write
    // a 'seen' baseline before the server's viewer_* arrives (clobbering a
    // cross-device unread). Only a loaded list (even empty []) releases it.
    const mod = await loadFresh();
    vi.useFakeTimers({ now: 5_000_000 });
    const { rerender } = renderHook(
      ({ c }: { c: readonly { id: string }[] | undefined }) => mod.useSeedReadState(c),
      { initialProps: { c: undefined as readonly { id: string }[] | undefined } },
    );

    // Loading: gate closed — mark-seen is a no-op (no baseline written).
    mod.markConversationSeen("conv-1");
    expect(mod.isConversationUnseen("conv-1", 6_000, "idle")).toBe(false);

    // Loaded (empty) list arrives: gate releases, mark-seen now writes.
    rerender({ c: [] });
    mod.markConversationSeen("conv-1");
    expect(mod.isConversationUnseen("conv-1", 6_000, "idle")).toBe(true); // 6000 > 5000 baseline
  });
});

describe("isConversationUnseen", () => {
  // TRIUNE-FULL-AUDIT-6ba95037a8292e
  it.skip("returns false with no baseline, when running, or when status is undefined", async () => {
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 1_000 }]);
    expect(mod.isConversationUnseen("missing", 2_000, "idle")).toBe(false);
    expect(mod.isConversationUnseen("conv-1", 2_000, "running")).toBe(false);
    expect(mod.isConversationUnseen("conv-1", 2_000, undefined)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-2f9c7e9742cc9e
  it.skip("returns true when finished and updated_at exceeds the baseline", async () => {
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 1_000 }]);
    expect(mod.isConversationUnseen("conv-1", 2_000, "idle")).toBe(true);
    expect(mod.isConversationUnseen("conv-1", 2_000, "failed")).toBe(true);
    expect(mod.isConversationUnseen("conv-1", 1_000, "idle")).toBe(false); // equal, not greater
  });
});

describe("markConversationSeen", () => {
  // TRIUNE-FULL-AUDIT-f604f91a3ae0c2
  it.skip("does nothing before the first seed (reload-clobber guard)", async () => {
    const mod = await loadFresh();
    vi.useFakeTimers({ now: 5_000_000 });
    mod.markConversationSeen("conv-1");
    // No PUT, and no baseline recorded (can't clobber a server unread the
    // list is about to seed).
    expect(putCount()).toBe(0);
    expect(mod.isConversationUnseen("conv-1", 6_000, "idle")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-c7d457fa4f5b8e
  it.skip("records the baseline and PUTs it after the first seed", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]); // flips hydrated, even for an empty list
    vi.useFakeTimers({ now: 5_000_000 });

    mod.markConversationSeen("conv-1");

    expect(mod.isConversationUnseen("conv-1", 4_000, "idle")).toBe(false); // 4000 < 5000 baseline
    expect(lastPutBody()).toEqual({ last_seen: 5_000, unread: false });
  });

  // TRIUNE-FULL-AUDIT-e44dd49b565df9
  it.skip("is a no-op for an explicitly-unread conversation", async () => {
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 4_999, viewer_unread: true }]);
    authFetch.mockClear();

    mod.markConversationSeen("conv-1", 6_000);

    expect(authFetch).not.toHaveBeenCalled(); // guarded: no write, no PUT
    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(true);
  });
});

describe("markConversationUnread", () => {
  // TRIUNE-FULL-AUDIT-f5b9162da2eaf1
  it.skip("pins the baseline just below updated_at and flags + PUTs unread", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    authFetch.mockClear();

    mod.markConversationUnread("conv-1", 5_000);

    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(true);
    expect(mod.isExplicitlyUnread("conv-1")).toBe(true);
    expect(lastPutBody()).toEqual({ last_seen: 4_999, unread: true });
  });

  // TRIUNE-FULL-AUDIT-0b710bd7d1abf8
  it.skip("still defers to status — a running session shows no dot", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    mod.markConversationUnread("conv-1", 5_000);
    expect(mod.isConversationUnseen("conv-1", 5_000, "running")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-c3256a48300093
  it.skip("survives an automatic mark-seen (the active-thread clobber guard)", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    mod.markConversationUnread("conv-1", 5_000);
    mod.markConversationSeen("conv-1", 6_000); // suppressed by the override
    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(true);
  });
});

describe("markConversationRead", () => {
  // TRIUNE-FULL-AUDIT-1958483de45f35
  it.skip("clears the explicit-unread override and the dot, PUTting the read state", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    mod.markConversationUnread("conv-1", 5_000);
    authFetch.mockClear();
    // Client wall clock (4000) lags the row's updated_at (5000) — the
    // baseline must still clear the dot by anchoring at updated_at.
    vi.useFakeTimers({ now: 4_000_000 });

    mod.markConversationRead("conv-1", 5_000);

    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(false);
    expect(mod.isExplicitlyUnread("conv-1")).toBe(false);
    expect(lastPutBody()).toEqual({ last_seen: 5_000, unread: false });
  });

  // TRIUNE-FULL-AUDIT-99d3291704c296
  it.skip("anchors to the wall clock when it leads updated_at (captures unpolled updates)", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    mod.markConversationUnread("conv-1", 5_000);
    vi.useFakeTimers({ now: 6_000_000 });

    mod.markConversationRead("conv-1", 5_000);

    // An update from before the read (5_500 < the 6_000 read time) that the
    // poll hadn't delivered yet stays read.
    expect(mod.isConversationUnseen("conv-1", 5_500, "idle")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-781d2c486f5b49
  it.skip("applies before the first seed — explicit intent is exempt from the hydration gate", async () => {
    const mod = await loadFresh();
    // No seedReadState: the user acts before the conversation list loads.
    mod.markConversationUnread("conv-1", 5_000);
    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(true);

    mod.markConversationRead("conv-1", 5_000);

    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(false);
    expect(mod.isExplicitlyUnread("conv-1")).toBe(false);
  });
});

describe("clearUnreadOverride", () => {
  // TRIUNE-FULL-AUDIT-2b961890c66789
  it.skip("removes the override, PUTs the cleared state, and re-enables mark-seen", async () => {
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 4_999, viewer_unread: true }]);
    authFetch.mockClear();

    mod.clearUnreadOverride("conv-1");

    expect(mod.isExplicitlyUnread("conv-1")).toBe(false);
    expect(lastPutBody()).toEqual({ last_seen: 4_999, unread: false });
    mod.markConversationSeen("conv-1", 5_000); // now takes hold
    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(false);
  });
});

describe("isExplicitlyUnread", () => {
  // TRIUNE-FULL-AUDIT-4605693fa5a3ed
  it.skip("tracks the explicit-unread override and clears on reopen", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    expect(mod.isExplicitlyUnread("conv-1")).toBe(false);
    mod.markConversationUnread("conv-1", 5_000);
    expect(mod.isExplicitlyUnread("conv-1")).toBe(true);
    mod.clearUnreadOverride("conv-1");
    expect(mod.isExplicitlyUnread("conv-1")).toBe(false);
  });
});

describe("useUnseenTick", () => {
  // TRIUNE-FULL-AUDIT-831e0976c7bcb0
  it.skip("re-renders subscribers when the mirror is written", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    const { result } = renderHook(() => mod.useUnseenTick());
    const before = result.current;
    act(() => mod.markConversationUnread("conv-1", 5_000));
    expect(result.current).not.toBe(before);
  });

  // TRIUNE-FULL-AUDIT-204a2f4267b9a7
  it.skip("stays at 0 without re-rendering when disabled", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return mod.useUnseenTick(false);
    });
    const rendersBefore = renders;
    act(() => mod.markConversationUnread("conv-1", 5_000));
    expect(result.current).toBe(0);
    expect(renders).toBe(rendersBefore);
  });
});

describe("useConversationReadState", () => {
  // TRIUNE-FULL-AUDIT-a6deacf0165dc4
  it.skip("does not re-render a row whose read state did not change", async () => {
    const mod = await loadFresh();
    mod.seedReadState([
      { id: "conv-1", viewer_last_seen: 1_000 },
      { id: "conv-2", viewer_last_seen: 1_000 },
    ]);
    let conv1Renders = 0;
    let conv2Renders = 0;
    const conv1 = renderHook(() => {
      conv1Renders += 1;
      return mod.useConversationReadState("conv-1", 2_000, "idle");
    });
    const conv2 = renderHook(() => {
      conv2Renders += 1;
      return mod.useConversationReadState("conv-2", 2_000, "idle");
    });
    const conv2Before = conv2Renders;

    act(() => mod.markConversationSeen("conv-1", 2_000));

    expect(conv1.result.current.unseen).toBe(false);
    expect(conv1Renders).toBeGreaterThan(1);
    expect(conv2.result.current.unseen).toBe(true);
    expect(conv2Renders).toBe(conv2Before);
  });

  // TRIUNE-FULL-AUDIT-e69936df80fb47
  it.skip("reports the explicit-unread bit independently of automatic unseen state", async () => {
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 1_000 }]);
    const { result } = renderHook(() => mod.useConversationReadState("conv-1", 2_000, "running"));

    act(() => mod.markConversationUnread("conv-1", 2_000));

    expect(result.current).toEqual({ unseen: false, explicitlyUnread: true });
  });
});

describe("useMarkConversationSeen", () => {
  it("reads a projected child's own update only in a visible foreground transcript", async () => {
    const mod = await loadFresh();
    vi.useFakeTimers({ now: 1_000_000 });
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const child = {
      id: "child",
      status: "idle" as const,
      updated_at: 3000,
      pending_elicitations_count: 0,
      parent_id: "parent",
      owned: true,
    };
    const parent = {
      id: "parent",
      title: null,
      object: "conversation" as const,
      created_at: 1,
      updated_at: 9000,
      labels: {},
      permission_level: null,
      sidebar_descendants: [child],
    };
    const timestamp = mod.conversationReadTimestamp("child", [parent], 2000, 2500);
    expect(timestamp).toBe(3000);
    expect(mod.conversationReadTimestamp("child", [parent], 2000, 4000)).toBe(4000);
    expect(mod.conversationReadTimestamp("child", [], 2000)).toBe(2000);
    const { rerender } = renderHook(
      ({ visible }) => mod.useMarkConversationSeen("child", timestamp, visible),
      { initialProps: { visible: false } },
    );
    act(() => mod.seedReadState([{ id: "child", viewer_last_seen: 1000 }]));
    focus.mockReturnValue(true);
    act(() => window.dispatchEvent(new Event("focus")));
    expect(putCount()).toBe(0);
    focus.mockReturnValue(false);
    rerender({ visible: true });
    expect(mod.isConversationUnseen("child", 3000, "idle")).toBe(true);
    hidden.mockReturnValue(true);
    focus.mockReturnValue(true);
    act(() => window.dispatchEvent(new Event("focus")));
    expect(putCount()).toBe(0);
    hidden.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(lastPutBody()).toEqual({ last_seen: 3000, unread: false });
    expect(mod.isConversationUnseen("child", 3000, "idle")).toBe(false);
    act(() => mod.markConversationUnread("child", 3000));
    rerender({ visible: false });
    rerender({ visible: true });
    expect(lastPutBody()).toEqual({ last_seen: 2999, unread: true });
    expect(putCount()).toBe(2);
  });
  // TRIUNE-FULL-AUDIT-db666d85c0443f
  it.skip("marks the active thread seen on mount when focused (after seed)", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    setWindowFocused(true);
    vi.useFakeTimers({ now: 5_000_000 });

    renderHook(() => mod.useMarkConversationSeen("conv-1", 4_000));

    expect(mod.isConversationUnseen("conv-1", 4_000, "idle")).toBe(false);
    expect(lastPutBody()).toEqual({ last_seen: 5_000, unread: false });
  });

  // TRIUNE-FULL-AUDIT-73d55756ed3388
  it.skip("anchors the baseline to the viewed updated_at when the server clock leads the client", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    setWindowFocused(true);
    // Client wall clock (5000) lags the server updated_at (6000) the user is
    // reading — clock skew between the hosted server and the desktop app.
    vi.useFakeTimers({ now: 5_000_000 });

    renderHook(() => mod.useMarkConversationSeen("conv-1", 6_000));

    // The just-read idle turn must not reappear as unseen, and the synced
    // baseline is the viewed updated_at, not the lagging wall clock.
    expect(mod.isConversationUnseen("conv-1", 6_000, "idle")).toBe(false);
    expect(lastPutBody()).toEqual({ last_seen: 6_000, unread: false });
  });

  // TRIUNE-FULL-AUDIT-b2d6665385582c
  it.skip("does NOT mark seen while the window is blurred", async () => {
    const mod = await loadFresh();
    mod.seedReadState([]);
    setWindowFocused(false);
    vi.useFakeTimers({ now: 5_000_000 });

    renderHook(() => mod.useMarkConversationSeen("conv-1", 4_000));

    expect(mod.isConversationUnseen("conv-1", 6_000, "idle")).toBe(false); // no baseline written
  });

  // TRIUNE-FULL-AUDIT-66ee7b791b58e4
  it.skip("preserves a seeded explicit-unread on reload (first mount does not clear)", async () => {
    // Reload landing back on /c/conv-1: the list seeds the server's unread,
    // and the first mount must neither clear the override nor mark seen.
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 4_999, viewer_unread: true }]);
    setWindowFocused(true);

    renderHook(() => mod.useMarkConversationSeen("conv-1", 5_000));

    expect(mod.isExplicitlyUnread("conv-1")).toBe(true);
    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-24c78cd095882d
  it.skip("clears the override on a genuine in-app reopen (id changes while mounted)", async () => {
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 4_999, viewer_unread: true }]);
    setWindowFocused(true);
    vi.useFakeTimers({ now: 9_000_000 });

    const { rerender } = renderHook(({ id }) => mod.useMarkConversationSeen(id, 5_000), {
      initialProps: { id: "conv-1" as string },
    });
    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(true); // still unread after mount

    rerender({ id: "conv-2" }); // navigate away
    rerender({ id: "conv-1" }); // reopen → override cleared, marked seen

    expect(mod.isExplicitlyUnread("conv-1")).toBe(false);
    expect(mod.isConversationUnseen("conv-1", 5_000, "idle")).toBe(false);
  });
});

describe("pod-independent read-state (replica sharding)", () => {
  // TRIUNE-FULL-AUDIT-fb004a04e9422f
  it.skip("seeds a read-as-of-load baseline when the server has no read-state", async () => {
    // Under replica sharding the list can be served by a pod that never
    // saw this user's read-state PUT (viewer_last_seen: null). The seed
    // falls back to the row's updated_at, so a turn finishing AFTER load
    // still lights the dot — previously the null seed froze the dot off.
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: null, updated_at: 1_000 }]);
    expect(mod.isConversationUnseen("conv-1", 1_000, "idle")).toBe(false); // read as of load
    expect(mod.isConversationUnseen("conv-1", 1_500, "idle")).toBe(true); // turn after load
  });

  // TRIUNE-FULL-AUDIT-3dd3d0018cf0c7
  it.skip("keeps baselines across a reload via localStorage, even when the serving pod can't", async () => {
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 1_000, updated_at: 1_000 }]);
    mod.markConversationSeen("conv-1", 2_000);
    expect(mod.isConversationUnseen("conv-1", 1_500, "idle")).toBe(false);

    // Reload lands on a pod with no read-state for this user: the stored
    // baseline survives, so the already-read turn stays read (no false
    // dot) and only genuinely newer activity lights it.
    const reloaded = await reloadKeepingStorage();
    reloaded.seedReadState([{ id: "conv-1", viewer_last_seen: null, updated_at: 1_500 }]);
    expect(reloaded.isConversationUnseen("conv-1", 1_500, "idle")).toBe(false);
    expect(reloaded.isConversationUnseen("conv-1", 2_500, "idle")).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-3b0895d0eb4c99
  it.skip("max-merges the server seed: a newer cross-device read wins, an older one can't lower", async () => {
    const mod = await loadFresh();
    mod.seedReadState([{ id: "conv-1", viewer_last_seen: 1_000 }]);
    mod.markConversationSeen("conv-1", 3_000);

    // Another device read up to 5_000 and its PUT landed on the pod now
    // serving the list → the higher server value wins on reload.
    const newer = await reloadKeepingStorage();
    newer.seedReadState([{ id: "conv-1", viewer_last_seen: 5_000 }]);
    expect(newer.isConversationUnseen("conv-1", 4_000, "idle")).toBe(false);

    // A pod holding only a STALE server value cannot lower the local
    // baseline (last-seen is monotonic).
    const stale = await reloadKeepingStorage();
    stale.seedReadState([{ id: "conv-1", viewer_last_seen: 100 }]);
    expect(stale.isConversationUnseen("conv-1", 4_000, "idle")).toBe(false);
    expect(stale.isConversationUnseen("conv-1", 6_000, "idle")).toBe(true);
  });
});
