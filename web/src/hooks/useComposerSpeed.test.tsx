// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateSession } from "@/lib/sessionsApi";
import type { NativeModelOption, Session } from "@/lib/types";
import { useDraftSpeed, useSessionSpeed } from "./useComposerSpeed";

vi.mock("@/lib/sessionsApi", () => ({
  sessionMetadataAuthority: () => "server",
  updateSession: vi.fn(),
}));
vi.mock("./useViewerId", () => ({ useIdentityReady: () => true }));
vi.mock("@/workbench/ScopedChatStore", () => {
  const state = { conversationId: "chat" };
  return {
    useConversationChatStore: () =>
      Object.assign((select: (value: typeof state) => string) => select(state), {
        getState: () => state,
      }),
  };
});

const model: NativeModelOption = { id: "sample", codex_service_tier_default: "default" };
const draft = { model, disabled: false, scopeKey: "account-a" };

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("draft speed", () => {
  it("never infers Fast from an advertised default and preserves explicit Standard", () => {
    const offered = { ...model, defaultServiceTier: "priority" };
    const { result } = renderHook(() => useDraftSpeed({ ...draft, model: offered }));
    expect(result.current.speedChoice?.checked).toBe(false);
    expect(result.current.speed).toBeUndefined();
    act(() => result.current.speedChoice?.onSelect?.());
    expect(result.current.speed).toBe("priority");
    act(() => result.current.speedChoice?.onSelect?.());
    expect(result.current.speed).toBe("default");
  });

  it.each([
    { ...draft, scopeKey: "account-b" },
    { ...draft, model: { ...model, id: "other" } },
    { ...draft, model: { id: "sample" } },
  ])("forgets an explicit upgrade on a scope or capability change %#", (next) => {
    const { result, rerender } = renderHook(useDraftSpeed, { initialProps: draft });
    act(() => result.current.speedChoice?.onSelect?.());
    expect(result.current.speed).toBe("priority");
    rerender(next);
    expect(result.current.speed).toBeUndefined();
    rerender(draft);
    expect(result.current.speedChoice?.checked).toBe(false);
    expect(result.current.speed).toBeUndefined();
  });

  it("has no action for missing support or disabled controls", () => {
    const { result, rerender } = renderHook(useDraftSpeed, { initialProps: draft });
    rerender({ ...draft, model: { id: model.id } });
    expect(result.current.speedChoice).toBeUndefined();
    rerender({ ...draft, disabled: true });
    expect(result.current.speedChoice?.onSelect).toBeUndefined();
  });
});

describe("session speed", () => {
  const key = ["session", "chat"];
  function renderSpeed(permissionLevel = 4, models = [model]) {
    const client = new QueryClient();
    client.setQueryData(key, { id: "chat", permissionLevel, codexModelOptions: models });
    const apply = vi.fn(async (change: () => Promise<unknown>) => {
      await change();
    });
    const { result } = renderHook(() => useSessionSpeed({ model, disabled: false, apply }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    return { result, apply, client };
  }

  it("only updates the active session tier after confirmation and preserves its catalog", async () => {
    const { result, apply, client } = renderSpeed();
    vi.mocked(updateSession).mockResolvedValueOnce({
      id: "chat",
      codexServiceTier: "priority",
    } as Session);
    await act(async () => {
      result.current?.onSelect?.();
      expect(result.current?.checked).toBe(false);
      await apply.mock.results[0].value;
    });
    expect(updateSession).toHaveBeenCalledWith("chat", { codexServiceTier: "priority" });
    await waitFor(() => expect(result.current?.checked).toBe(true));
    expect(client.getQueryData<Session>(key)?.codexModelOptions).toEqual([model]);

    vi.mocked(updateSession).mockRejectedValueOnce(new Error("refused"));
    result.current?.onSelect?.();
    await expect(apply.mock.results[1].value).rejects.toThrow("refused");
    expect(updateSession).toHaveBeenLastCalledWith("chat", { codexServiceTier: "default" });
    expect(result.current?.checked).toBe(true);
  });

  it("requires ownership and matching runner support", () => {
    expect(renderSpeed(2).result.current).toBeUndefined();
    expect(renderSpeed(4, []).result.current).toBeUndefined();
  });

  it("does not display advertised priority as a confirmed Fast selection", () => {
    const offered = { ...model, defaultServiceTier: "priority" };
    const { result } = renderSpeed(4, [offered]);
    expect(result.current?.checked).toBe(false);
    expect(updateSession).not.toHaveBeenCalled();
  });

  it("allows explicit Standard on a verified Fast thread without posting inherited Fast", async () => {
    const { result, apply } = renderSpeed(4, [
      { ...model, codex_service_tier_default: "priority" },
    ]);
    expect(result.current?.checked).toBe(true);
    expect(updateSession).not.toHaveBeenCalled();
    vi.mocked(updateSession).mockResolvedValueOnce({
      id: "chat",
      codexServiceTier: "default",
    } as Session);
    await act(async () => {
      result.current?.onSelect?.();
      await apply.mock.results[0].value;
    });
    expect(updateSession).toHaveBeenCalledWith("chat", { codexServiceTier: "default" });
    await waitFor(() => expect(result.current?.checked).toBe(false));
  });
});
