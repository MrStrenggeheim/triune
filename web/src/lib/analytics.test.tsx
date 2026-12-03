import { afterEach, describe, expect, it, vi } from "vitest";
import { render, renderHook, act } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import type { ReactNode } from "react";

import { setOmnigentHostConfig, type OmnigentAnalyticsEvent } from "@/lib/host";
import {
  emitOmnigentAnalytics,
  emitInteractionPhase,
  useOmnigentAnalytics,
  useOmnigentPageView,
} from "@/lib/analytics";
import { startTimedInteraction } from "@/lib/analyticsEmit";

afterEach(() => {
  // Reset the module-singleton host config between tests. The empty-config
  // guard only blocks clobbering a fetcher, so an analytics-only reset clears.
  setOmnigentHostConfig({});
});

describe("emitOmnigentAnalytics", () => {
  // TRIUNE-FULL-AUDIT-dd772c2adb0f8c
  it.skip("is a no-op when no host sink is configured", () => {
    // No throw, nothing to observe — standalone behavior.
    expect(() => emitOmnigentAnalytics({ type: "click", componentId: "x" })).not.toThrow();
  });

  // TRIUNE-FULL-AUDIT-9a161f82abfb06
  it.skip("forwards the event to the host sink when configured", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });
    const event: OmnigentAnalyticsEvent = {
      type: "click",
      componentId: "x",
      componentKind: "button",
    };
    emitOmnigentAnalytics(event);
    expect(analytics).toHaveBeenCalledExactlyOnceWith(event);
  });

  // TRIUNE-FULL-AUDIT-b23d0e0652a582
  it.skip("swallows a throwing host sink so it can't break the primary action", () => {
    // The wrappers emit BEFORE running the caller's handler, so a sink that
    // throws must not propagate up and suppress the user's action.
    setOmnigentHostConfig({
      analytics: () => {
        throw new Error("host sink blew up");
      },
    });
    expect(() => emitOmnigentAnalytics({ type: "click", componentId: "x" })).not.toThrow();
  });
});

describe("emitInteractionPhase", () => {
  // TRIUNE-FULL-AUDIT-84110f12770848
  it.skip("is a no-op when no host sink is configured", () => {
    expect(() =>
      emitInteractionPhase({
        interactionId: "run_1",
        interactionKind: "agent_run",
        phase: "start",
      }),
    ).not.toThrow();
  });

  // TRIUNE-FULL-AUDIT-ab6ea217d45239
  it.skip("forwards a start phase, then a complete phase carrying status and duration", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });

    emitInteractionPhase({ interactionId: "run_1", interactionKind: "agent_run", phase: "start" });
    expect(analytics).toHaveBeenLastCalledWith({
      type: "interaction_phase",
      interactionId: "run_1",
      interactionKind: "agent_run",
      phase: "start",
    });

    emitInteractionPhase({
      interactionId: "run_1",
      interactionKind: "agent_run",
      phase: "complete",
      status: "success",
      durationMs: 1234,
    });
    expect(analytics).toHaveBeenLastCalledWith({
      type: "interaction_phase",
      interactionId: "run_1",
      interactionKind: "agent_run",
      phase: "complete",
      status: "success",
      durationMs: 1234,
    });
  });
});

describe("startTimedInteraction", () => {
  // TRIUNE-FULL-AUDIT-9728660255592a
  it.skip("emits start immediately, then complete(success) with duration on complete()", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });

    const interaction = startTimedInteraction("get_session", "sess_1");
    expect(analytics).toHaveBeenCalledExactlyOnceWith({
      type: "interaction_phase",
      interactionId: "sess_1",
      interactionKind: "get_session",
      phase: "start",
    });

    interaction.complete();
    expect(analytics).toHaveBeenLastCalledWith({
      type: "interaction_phase",
      interactionId: "sess_1",
      interactionKind: "get_session",
      phase: "complete",
      status: "success",
      durationMs: expect.any(Number),
    });
  });

  // TRIUNE-FULL-AUDIT-86358e96729a46
  it.skip("fail() completes with a failure status", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });

    startTimedInteraction("create_session_sandbox", "sess_2").fail();

    expect(analytics).toHaveBeenLastCalledWith({
      type: "interaction_phase",
      interactionId: "sess_2",
      interactionKind: "create_session_sandbox",
      phase: "complete",
      status: "failure",
      durationMs: expect.any(Number),
    });
  });

  // TRIUNE-FULL-AUDIT-09965167bc3108
  it.skip("is idempotent — only the first settle emits a complete", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });

    const interaction = startTimedInteraction("list_sessions", "l1");
    interaction.complete();
    interaction.fail(); // ignored
    interaction.complete(); // ignored

    // Exactly one start + one complete.
    expect(analytics).toHaveBeenCalledTimes(2);
    expect(analytics).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: "complete", status: "success" }),
    );
  });

  // TRIUNE-FULL-AUDIT-7dab37e5fc072c
  it.skip("generates one correlation id shared by start and complete when none is given", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });

    startTimedInteraction("list_sessions").complete();

    const phases = analytics.mock.calls.map(
      (c) => c[0] as { interactionId: string; phase: string },
    );
    expect(phases[0]?.interactionId).toBe(phases[1]?.interactionId);
    expect(phases[0]?.interactionId).toEqual(expect.any(String));
  });

  // TRIUNE-FULL-AUDIT-0e7e9f076ab459
  it.skip("never throws even when the host sink throws (telemetry can't break the caller)", () => {
    setOmnigentHostConfig({
      analytics: () => {
        throw new Error("host sink blew up");
      },
    });

    expect(() => startTimedInteraction("get_session", "s").complete()).not.toThrow();
  });
});

describe("useOmnigentAnalytics", () => {
  // TRIUNE-FULL-AUDIT-bda66f3cc59243
  it.skip("forwards trackInteraction to the host sink", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });
    const { result } = renderHook(() => useOmnigentAnalytics());

    result.current.trackInteraction({
      interactionId: "call_1",
      interactionKind: "tool_call",
      phase: "complete",
      name: "shell",
      durationMs: 42,
    });
    expect(analytics).toHaveBeenCalledExactlyOnceWith({
      type: "interaction_phase",
      interactionId: "call_1",
      interactionKind: "tool_call",
      phase: "complete",
      name: "shell",
      durationMs: 42,
    });
  });

  // TRIUNE-FULL-AUDIT-0eed65262d48d9
  it.skip("redacts field values by default and forwards only when declared PII-free", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });
    const { result } = renderHook(() => useOmnigentAnalytics());

    result.current.trackValueChange("field", "input", "secret text");
    expect(analytics).toHaveBeenLastCalledWith({
      type: "value_change",
      componentId: "field",
      componentKind: "input",
      value: undefined,
    });

    result.current.trackValueChange("filter", "select", "active", { valueHasNoPii: true });
    expect(analytics).toHaveBeenLastCalledWith({
      type: "value_change",
      componentId: "filter",
      componentKind: "select",
      value: "active",
    });
  });
});

describe("useOmnigentPageView", () => {
  // useOmnigentPageView reads useLocation, so it needs a router. Render at a
  // fixed path and let a rerender's `path` prop drive navigation.
  const atPath = (path: string) => {
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
    );
    return Wrapper;
  };

  // TRIUNE-FULL-AUDIT-82a124f6bf6213
  it.skip("fires exactly one page_view on mount", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });
    renderHook(() => useOmnigentPageView("chat"), { wrapper: atPath("/c/a") });
    expect(analytics).toHaveBeenCalledExactlyOnceWith({ type: "page_view", pageId: "chat" });
  });

  // TRIUNE-FULL-AUDIT-6587ed002016e8
  it.skip("does not re-fire on re-render at the same path", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });
    const { rerender } = renderHook(() => useOmnigentPageView("chat"), { wrapper: atPath("/c/a") });
    rerender();
    expect(analytics).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-8bdc17c4c224b4
  it.skip("re-fires under the same pageId when the pathname changes (chat /c/a -> /c/b)", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });
    // One mounted component (like ChatPage) that navigates between conversations
    // in place. The hook must re-emit on the pathname change even though pageId
    // stays "chat" — the regression this guards against.
    let navigate: ReturnType<typeof useNavigate>;
    function ChatLike() {
      useOmnigentPageView("chat");
      navigate = useNavigate();
      return null;
    }
    render(
      <MemoryRouter initialEntries={["/c/a"]}>
        <ChatLike />
      </MemoryRouter>,
    );
    expect(analytics).toHaveBeenCalledTimes(1);
    act(() => navigate("/c/b"));
    expect(analytics).toHaveBeenCalledTimes(2);
    expect(analytics).toHaveBeenLastCalledWith({ type: "page_view", pageId: "chat" });
  });
});
