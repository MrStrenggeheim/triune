// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { setMobileChatAccess } from "./host";
import {
  dispatchNativeAction,
  startNativeWorkspace,
  useNativeActive,
  useNativeAvailable,
  useNativeSurface,
  useNativeSuspension,
  type NativeHandler,
} from "./nativeWorkspace";

interface Packet {
  v: number;
  kind: string;
  epoch: string;
  token?: string;
  surface?: string;
  frame?: object;
}

function shell() {
  const packets: Packet[] = [];
  let receive: ((msg: unknown) => Promise<boolean>) | null = null;
  const api = {
    kind: "ios",
    workspaceVersion: 1,
    postWorkspace(json: string) {
      packets.push(JSON.parse(json));
    },
    onWorkspaceCommand(handler: (msg: unknown) => Promise<boolean>) {
      receive = handler;
      return () => {
        receive = null;
      };
    },
  };
  vi.stubGlobal("triuneNative", api);
  return {
    api,
    packets,
    send(msg: object) {
      return receive ? receive(msg) : Promise.resolve(false);
    },
    async accept(p: Packet) {
      await act(async () => {
        await receive?.({ ...p, kind: "accept", accepted: true });
      });
    },
    async ready() {
      const first = packets.at(-1);
      expect(first?.kind).toBe("ready");
      await act(async () => {
        await receive?.(first);
      });
    },
  };
}

let stop: (() => void) | undefined;
const tick = () => act(() => vi.advanceTimersByTime(23));
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  setMobileChatAccess(undefined);
  cleanup();
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("native control ownership", () => {
  it("retries a lost ready in the same epoch and accepts duplicate replies without replay", async () => {
    const peer = shell();
    const handle = vi.fn(() => true);
    stop = startNativeWorkspace();
    const view = renderHook(() => useNativeSurface("navigation", "chat", {}, handle));
    const first = peer.packets[0];
    act(() => vi.advanceTimersToNextTimer());
    expect(peer.packets).toEqual([first, first]);
    expect(view.result.current).toBe(false);
    await peer.ready();
    tick();
    const offer = peer.packets.at(-1)!;
    expect(offer.kind).toBe("offer");
    await peer.accept(offer);
    tick();
    expect(vi.getTimerCount()).toBe(0);
    const command = { ...offer, kind: "action", serial: 1, action: { type: "select" } };
    expect(await peer.send(command)).toBe(true);
    expect(await peer.send(first)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(await peer.send(command)).toBe(false);
    act(() => vi.advanceTimersByTime(60_000));
    expect(peer.packets).toEqual([first, first, offer]);
    expect(view.result.current).toBe(true);
    expect(handle).toHaveBeenCalledOnce();
  });

  it("recovers a failed post without retrying while permission is paused", async () => {
    const peer = shell();
    const post = vi.spyOn(peer.api, "postWorkspace").mockImplementationOnce(() => {
      throw new Error("bridge unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stop = startNativeWorkspace();
    warn.mockRestore();
    setMobileChatAccess(() => false);
    act(() => vi.advanceTimersToNextTimer());
    expect(post).toHaveBeenCalledOnce();
    setMobileChatAccess(() => true);
    act(() => vi.advanceTimersToNextTimer());
    expect(peer.packets).toEqual([JSON.parse(post.mock.calls[0][0])]);
    await peer.ready();
    expect(renderHook(useNativeAvailable).result.current).toBe(true);
  });

  it("keeps web controls after bounded retries when the shell never replies", () => {
    const peer = shell();
    stop = startNativeWorkspace();
    const view = renderHook(useNativeAvailable);
    act(() => vi.advanceTimersByTime(60_000));
    expect(peer.packets).toHaveLength(4);
    expect(peer.packets.every((packet) => packet.kind === "ready")).toBe(true);
    expect(view.result.current).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels retries on teardown and ignores a late reply from the previous viewer", async () => {
    const peer = shell();
    stop = startNativeWorkspace("first");
    const stale = peer.packets[0];
    stop?.();
    expect(vi.getTimerCount()).toBe(0);
    stop = startNativeWorkspace("second");
    const current = peer.packets.at(-1)!;
    expect(current.epoch).not.toBe(stale.epoch);
    expect(await peer.send(stale)).toBe(false);
    await peer.ready();
    act(() => vi.advanceTimersByTime(60_000));
    expect(peer.packets).toEqual([stale, { ...stale, kind: "end" }, current]);
    expect(renderHook(useNativeAvailable).result.current).toBe(true);
  });

  it("blocks foreground writes until the current disclosure is valid", async () => {
    const peer = shell();
    stop = startNativeWorkspace();
    await peer.ready();
    const decision = vi.fn(() => true);
    renderHook(() => useNativeSurface("approval", "chat", { id: "request" }, decision));
    tick();
    const offer = peer.packets.at(-1)!;
    await peer.accept(offer);
    setMobileChatAccess(() => false);
    const message = { ...offer, kind: "action", serial: 1, action: { type: "accept" } };
    expect(await peer.send(message)).toBe(false);
    expect(await dispatchNativeAction("approval", { type: "accept" })).toBe(false);
    expect(decision).not.toHaveBeenCalled();
    expect(await dispatchNativeAction("approval", { type: "dismiss" })).toBe(true);
    setMobileChatAccess(() => true);
    expect(await peer.send(message)).toBe(false);
    expect(await peer.send({ ...message, serial: 2 })).toBe(true);
  });

  it("renegotiates on cached page restoration and ignores stale actions", async () => {
    const peer = shell();
    stop = startNativeWorkspace();
    await peer.ready();
    const handle = vi.fn(() => true);
    const view = renderHook(() =>
      useNativeSurface("navigation", "chat", { title: "Sessions" }, handle),
    );
    tick();
    const previous = peer.packets.at(-1)!;
    await peer.accept(previous);
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    });
    expect(view.result.current).toBe(false);
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await peer.ready();
    tick();
    const replacement = peer.packets.at(-1)!;
    expect(replacement.epoch).not.toEqual(previous.epoch);
    expect(replacement.token).not.toEqual(previous.token);
    await peer.accept(replacement);
    expect(
      await peer.send({ ...previous, kind: "action", serial: 22, action: { type: "select" } }),
    ).toBe(false);
    expect(handle).not.toHaveBeenCalled();
    expect(view.result.current).toBe(true);
  });

  it("does not serialize unrelated conversation state or repeat a withdrawal", async () => {
    const peer = shell();
    stop = startNativeWorkspace();
    await peer.ready();
    const read = vi.fn(() => "a".repeat(128 * 1024));
    const transcript = renderHook(
      (data: object) => useNativeSurface("transcript", "chat", data, () => true),
      {
        initialProps: {
          get body() {
            return read();
          },
        } as object,
      },
    );
    tick();
    await peer.accept(peer.packets.at(-1)!);
    tick();
    const before = read.mock.calls.length;
    const sidebar = renderHook(
      (n: number) => useNativeSurface("navigation", "owner", { count: n }, () => true),
      { initialProps: 0 },
    );
    for (let n = 1; n < 5; n++) {
      sidebar.rerender(n);
      tick();
    }
    expect(read).toHaveBeenCalledTimes(before);
    transcript.rerender({ body: "b".repeat(2 * 1024 * 1024) });
    tick();
    sidebar.rerender(6);
    tick();
    expect(peer.packets.filter((p) => p.kind === "remove")).toHaveLength(1);
    transcript.rerender({ body: "short" });
    tick();
    expect(peer.packets.at(-1)).toMatchObject({ kind: "offer", surface: "transcript" });
  });

  it("falls back on a broken listener and can start with a repaired bridge", async () => {
    const broken = shell();
    vi.spyOn(broken.api, "onWorkspaceCommand").mockImplementation(() => {
      throw new Error("unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(startNativeWorkspace()).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    const repaired = shell();
    stop = startNativeWorkspace();
    await repaired.ready();
    expect(renderHook(useNativeAvailable).result.current).toBe(true);
  });

  it("suspends through the last open report or confirmation dialog", async () => {
    const peer = shell();
    stop = startNativeWorkspace();
    await peer.ready();
    const view = renderHook(() => useNativeSurface("model", "chat", { open: false }, () => true));
    tick();
    await peer.accept(peer.packets.at(-1)!);
    const first = document.createElement("section");
    const second = document.createElement("section");
    for (const element of [first, second]) {
      element.dataset.slot = "dialog-content";
      element.dataset.state = "open";
      element.setAttribute("role", "dialog");
      vi.spyOn(element, "getClientRects").mockReturnValue([
        new DOMRect(0, 0, 320, 480),
      ] as unknown as DOMRectList);
    }
    await act(async () => {
      document.body.append(first);
    });
    expect(view.result.current).toBe(false);
    await act(async () => {
      document.body.append(second);
    });
    expect(view.result.current).toBe(false);
    await act(async () => {
      second.remove();
    });
    expect(view.result.current).toBe(false);
    await act(async () => {
      first.remove();
    });
    expect(view.result.current).toBe(true);
  });

  it("restores the native pane when a retained approvals popover closes", async () => {
    const peer = shell();
    stop = startNativeWorkspace();
    await peer.ready();
    const view = renderHook(() =>
      useNativeSurface("navigation", "chat", { title: "Test" }, () => true),
    );
    tick();
    await peer.accept(peer.packets.at(-1)!);
    const wrapper = document.createElement("div");
    const popup = document.createElement("div");
    wrapper.setAttribute("data-radix-popper-content-wrapper", "");
    wrapper.append(popup);
    popup.setAttribute("role", "dialog");
    popup.dataset.state = "open";
    for (const element of [wrapper, popup]) {
      vi.spyOn(element, "getClientRects").mockReturnValue([
        new DOMRect(5, 5, 120, 80),
      ] as unknown as DOMRectList);
    }
    await act(async () => {
      document.body.append(wrapper);
    });
    expect(view.result.current).toBe(false);
    await act(async () => {
      popup.hidden = true;
      popup.dataset.state = "closed";
    });
    expect(view.result.current).toBe(true);
    expect(peer.packets.at(-1)).toMatchObject({ kind: "suspend", suspended: false });
    wrapper.remove();
  });

  it.each([
    ["ios", 0],
    ["ios", 2],
    ["electron", 1],
    ["android", 1],
  ])("retains web controls for %s v%s", (kind, version) => {
    const peer = shell();
    Object.assign(peer.api, { kind, workspaceVersion: version });
    stop = startNativeWorkspace();
    expect(stop).toBeUndefined();
    expect(peer.packets).toEqual([]);
  });

  it("keeps the web control until the current shell explicitly accepts", async () => {
    const peer = shell();
    const handle = vi.fn(() => true);
    stop = startNativeWorkspace();
    const view = renderHook(() =>
      useNativeSurface("navigation", "alpha", { title: "My chat" }, handle),
    );
    tick();
    expect(view.result.current).toBe(false);
    expect(peer.packets).toHaveLength(1);
    await peer.ready();
    tick();
    const offer = peer.packets.at(-1)!;
    expect(offer).toMatchObject({
      kind: "offer",
      surface: "navigation",
      state: { title: "My chat" },
    });
    expect(await dispatchNativeAction("navigation", { type: "select" })).toBe(false);
    await peer.accept({ ...offer, epoch: "previous" });
    expect(view.result.current).toBe(false);
    await peer.accept(offer);
    expect(view.result.current).toBe(true);
    const command = { ...offer, kind: "action", serial: 1, action: { type: "select", id: "a" } };
    expect(await peer.send(command)).toBe(true);
    expect(await peer.send(command)).toBe(false);
    expect(handle).toHaveBeenCalledExactlyOnceWith(command.action);
    view.unmount();
    expect(peer.packets.at(-1)?.kind).toBe("remove");
    expect(await peer.send({ ...command, serial: 2 })).toBe(false);
  });

  it("refuses approval replays across session, permission and account changes", async () => {
    const peer = shell();
    const accept = vi.fn(() => true);
    stop = startNativeWorkspace();
    await peer.ready();
    const owner = renderHook(
      (scope: string | null) => useNativeSurface("approval", scope, { id: "one" }, accept),
      { initialProps: "first" as string | null },
    );
    tick();
    const old = peer.packets.at(-1)!;
    await peer.accept(old);
    owner.rerender("second");
    expect(owner.result.current).toBe(false);
    tick();
    const next = peer.packets.at(-1)!;
    expect(next.token).not.toEqual(old.token);
    const stale = { ...old, kind: "action", serial: 2, action: { type: "accept", id: "one" } };
    await peer.accept(next);
    expect(await peer.send(stale)).toBe(false);
    owner.rerender(null);
    expect(await peer.send({ ...stale, token: next.token })).toBe(false);
    act(() => {
      stop?.();
      stop = startNativeWorkspace();
    });
    await peer.ready();
    expect(await peer.send(stale)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it("withdraws conflicting publishers and restores just the surviving owner", async () => {
    const peer = shell();
    stop = startNativeWorkspace();
    await peer.ready();
    const useOffer = () => useNativeSurface("model", "chat", { open: false }, () => true);
    const first = renderHook(useOffer);
    tick();
    const old = peer.packets.at(-1)!;
    await peer.accept(old);
    const second = renderHook(useOffer);
    tick();
    expect(first.result.current).toBe(false);
    expect(second.result.current).toBe(false);
    expect(await dispatchNativeAction("model", { type: "open" })).toBe(false);
    second.unmount();
    tick();
    const next = peer.packets.at(-1)!;
    expect(next.kind).toBe("offer");
    expect(next.token).not.toEqual(old.token);
    await peer.accept(next);
    expect(first.result.current).toBe(true);
  });

  it("keeps the accepted iOS composer through keyboard resize until it leaves the shell", async () => {
    const peer = shell();
    stop = startNativeWorkspace();
    await peer.ready();
    vi.stubGlobal("innerWidth", 402);
    vi.stubGlobal("innerHeight", 532);
    const root = document.createElement("main");
    root.className = "app-shell";
    root.dataset.iosNative = "true";
    const card = document.createElement("div");
    root.append(card);
    document.body.append(root);
    const bounds = vi
      .spyOn(root, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 402, 874));
    const rect = vi
      .spyOn(card, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(24, 758, 354, 78));
    const edit = vi.fn(() => true);
    const view = renderHook(() => useNativeSurface("composer", "chat", {}, edit, card));
    const resize = () => {
      window.dispatchEvent(new Event("resize"));
      tick();
    };
    tick();
    expect(peer.packets.at(-1)?.kind).toBe("ready");
    vi.stubGlobal("innerHeight", 874);
    resize();
    const offer = peer.packets.at(-1)!;
    await peer.accept(offer);
    const command = { ...offer, kind: "action", serial: 1, action: { type: "edit", value: "t" } };

    // WebKit can shrink before UIKit's viewport has reached the app shell.
    vi.stubGlobal("innerHeight", 532);
    expect(await peer.send(command)).toBe(true);
    resize();
    expect(view.result.current).toBe(true);
    expect(peer.packets.at(-1)).toBe(offer);
    expect(await peer.send(command)).toBe(false);
    expect(await peer.send({ ...command, serial: 2 })).toBe(true);

    bounds.mockReturnValue(new DOMRect(0, 0, 402, 532));
    rect.mockReturnValue(new DOMRect(24, 416, 354, 78));
    resize();
    expect(peer.packets.at(-1)).toMatchObject({
      kind: "offer",
      token: offer.token,
      frame: { y: 416 },
    });
    expect(await peer.send({ ...command, serial: 3 })).toBe(true);

    // A taller browser does not make an anchor clipped by the shell visible.
    vi.stubGlobal("innerHeight", 874);
    rect.mockReturnValue(new DOMRect(24, 532, 354, 78));
    resize();
    expect(peer.packets.at(-1)).toMatchObject({ kind: "remove", token: offer.token });
    expect(view.result.current).toBe(false);
    expect(await peer.send({ ...command, serial: 4 })).toBe(false);
    rect.mockReturnValue(new DOMRect(24, 416, 354, 78));
    resize();
    const restored = peer.packets.at(-1)!;
    expect(restored.token).not.toBe(offer.token);
    await peer.accept(restored);
    expect(await peer.send({ ...command, serial: 5 })).toBe(false);
    bounds.mockReturnValue(new DOMRect());
    await act(async () => {
      expect(await peer.send({ ...command, token: restored.token, serial: 6 })).toBe(false);
    });
    expect(peer.packets.at(-1)).toMatchObject({ kind: "remove", token: restored.token });
    expect(edit).toHaveBeenCalledTimes(3);
    root.remove();
  });

  it("uses the current handler without changing the token for a streamed edit", async () => {
    const peer = shell();
    stop = startNativeWorkspace();
    await peer.ready();
    const box = document.createElement("section");
    document.body.append(box);
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue(new DOMRect(2, 79, 335, 501));
    const first = vi.fn(() => true);
    const next = vi.fn(() => true);
    const view = renderHook(
      ({ handle, body }: { handle: NativeHandler; body: string }) =>
        useNativeSurface("transcript", "chat", { body }, handle, box),
      { initialProps: { handle: first, body: "hello" } },
    );
    tick();
    const old = peer.packets.at(-1)!;
    expect(old.frame).toMatchObject({ x: 2, y: 79, width: 335, height: 501 });
    await peer.accept(old);
    view.rerender({ handle: next, body: "hello world" });
    tick();
    expect(peer.packets.at(-1)).toMatchObject({ token: old.token, state: { body: "hello world" } });
    expect(await dispatchNativeAction("transcript", { type: "history" })).toBe(true);
    expect(next).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    box.remove();
    expect(await dispatchNativeAction("transcript", { type: "history" })).toBe(false);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    tick();
    expect(view.result.current).toBe(false);
  });

  it("blocks native commands while web overlays own the workspace and fails closed on oversize data", async () => {
    const peer = shell();
    stop = startNativeWorkspace();
    await peer.ready();
    const handle = vi.fn(() => true);
    const view = renderHook(
      ({ paused, text }: { paused: boolean; text: string }) => {
        useNativeSuspension(paused);
        useNativeSurface("settings", "owner", { text }, handle);
        return [useNativeAvailable(), useNativeActive("settings")];
      },
      { initialProps: { paused: false, text: "initial" } },
    );
    tick();
    await peer.accept(peer.packets.at(-1)!);
    view.rerender({ paused: true, text: "initial" });
    expect(view.result.current).toEqual([true, false]);
    expect(await dispatchNativeAction("settings", { type: "open" })).toBe(false);
    expect(handle).not.toHaveBeenCalled();
    view.rerender({ paused: false, text: "initial" });
    expect(view.result.current).toEqual([true, true]);
    view.rerender({ paused: false, text: "文".repeat(750000) });
    tick();
    expect(view.result.current).toEqual([true, false]);
    expect(peer.packets.at(-1)?.kind).toBe("remove");
  });
});
