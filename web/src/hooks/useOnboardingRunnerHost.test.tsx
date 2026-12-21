// Modified for Triune.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Host } from "@/hooks/useHosts";
import { ONBOARDING_RUNNER_GRACE_MS, useOnboardingRunnerHost } from "./useOnboardingRunnerHost";

const bridge = vi.hoisted(() => ({
  takeOnboardingRunner: vi.fn<() => Promise<"local" | null>>(),
  getHostIdentity: vi.fn<() => Promise<{ cliInstalled: boolean; hostId: string | null } | null>>(),
}));
vi.mock("@/lib/nativeBridge", () => ({
  isElectronShell: () => true,
  takeOnboardingRunner: bridge.takeOnboardingRunner,
  getHostIdentity: bridge.getHostIdentity,
}));

beforeEach(() => {
  bridge.getHostIdentity.mockResolvedValue({ cliInstalled: true, hostId: "laptop" });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  bridge.takeOnboardingRunner.mockReset();
  bridge.getHostIdentity.mockReset();
});

function host(host_id: string, status: Host["status"] = "online"): Host {
  return { host_id, name: host_id, owner: "me", status };
}

describe("useOnboardingRunnerHost", () => {
  it("holds the default until the shell answers, then lets it through when nothing was picked", async () => {
    bridge.takeOnboardingRunner.mockResolvedValue(null);
    const { result } = renderHook(() => useOnboardingRunnerHost([host("laptop")]));
    expect(result.current.pending).toBe(true);
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.hostId).toBeNull();
    expect(bridge.takeOnboardingRunner).toHaveBeenCalledOnce();
  });

  it("resolves 'local' to this machine's host once it's online", async () => {
    bridge.takeOnboardingRunner.mockResolvedValue("local");
    const { result, rerender } = renderHook(({ hosts }) => useOnboardingRunnerHost(hosts), {
      initialProps: { hosts: [host("laptop", "offline"), host("box")] },
    });
    await waitFor(() => expect(bridge.takeOnboardingRunner).toHaveBeenCalled());
    expect(result.current).toMatchObject({ pending: true, hostId: null });
    rerender({ hosts: [host("laptop"), host("box")] });
    expect(result.current).toEqual({ pending: false, hostId: "laptop" });
  });

  it("stops waiting after the grace period", async () => {
    vi.useFakeTimers();
    bridge.takeOnboardingRunner.mockResolvedValue("local");
    const { result } = renderHook(() => useOnboardingRunnerHost([]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.pending).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_RUNNER_GRACE_MS);
    });
    expect(result.current.pending).toBe(false);
  });

  it("keeps a resolved runner past the grace period", async () => {
    vi.useFakeTimers();
    bridge.takeOnboardingRunner.mockResolvedValue("local");
    const { result } = renderHook(() => useOnboardingRunnerHost([host("laptop")]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.hostId).toBe("laptop");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_RUNNER_GRACE_MS * 2);
    });
    expect(result.current).toEqual({ pending: false, hostId: "laptop" });
  });

  it("treats a failed handoff as nothing picked", async () => {
    bridge.takeOnboardingRunner.mockRejectedValue(new Error("ipc down"));
    const { result } = renderHook(() => useOnboardingRunnerHost([host("laptop")]));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.hostId).toBeNull();
  });

  it("gives up without this machine's identity, rather than guess", async () => {
    bridge.getHostIdentity.mockResolvedValue(null);
    bridge.takeOnboardingRunner.mockResolvedValue("local");
    // The only online host could be this laptop.
    const { result } = renderHook(() => useOnboardingRunnerHost([host("laptop")]));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.hostId).toBeNull();
  });

  it("gives up on 'local' right away when this machine has no host id", async () => {
    bridge.getHostIdentity.mockResolvedValue({ cliInstalled: true, hostId: null });
    bridge.takeOnboardingRunner.mockResolvedValue("local");
    const { result } = renderHook(() => useOnboardingRunnerHost([host("box")]));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.hostId).toBeNull();
  });

  it("stops waiting even if the shell never answers", async () => {
    vi.useFakeTimers();
    bridge.takeOnboardingRunner.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useOnboardingRunnerHost([host("laptop")]));
    expect(result.current.pending).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONBOARDING_RUNNER_GRACE_MS);
    });
    expect(result.current.pending).toBe(false);
  });
});
