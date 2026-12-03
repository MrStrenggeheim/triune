import { Toaster } from "@/components/ui/sonner";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/lib/notifications";
import { ArcaShutdownBanner } from "./ArcaShutdownBanner";
import { useArcaShutdownBanner } from "@/hooks/useArcaShutdownBanner";
import {
  isDismissedToday,
  isWarnedToday,
  resetArcaWarningStorageForTests,
} from "@/lib/arcaShutdownWarning";
import { copyText } from "@/lib/clipboard";

const MON_5PM = new Date(2026, 9, 5, 17, 0);
const WED_5PM = new Date(2026, 9, 7, 17, 0);
const THU_5PM = new Date(2026, 9, 8, 17, 0);
const TUE_9AM = new Date(2026, 9, 6, 9, 0);
const state = vi.hoisted(() => ({
  enabled: true,
  now: new Date(2026, 9, 5, 17, 0),
  hosts: [{ host_id: "arca", name: "jackson's arca", status: "online" }],
}));

vi.mock("@/hooks/useHosts", () => ({
  useHosts: () => ({ data: state.hosts }),
}));
vi.mock("@/hooks/useNow", () => ({
  useNowSelector: (select: (now: Date) => string, { enabled }: { enabled: boolean }) =>
    enabled ? select(state.now) : "",
}));
vi.mock("@/lib/CapabilitiesContext", () => ({ useServerInfo: () => ({}) }));
vi.mock("@/lib/capabilities", () => ({ isFeatureEnabled: () => state.enabled }));
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn() }));

function Banner({ hostId = "arca" }: { hostId?: string }) {
  const warning = useArcaShutdownBanner();
  return warning.showForHost(hostId) ? <ArcaShutdownBanner warning={warning} /> : null;
}

beforeEach(() => {
  toast.dismiss();
  render(<Toaster />);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MON_5PM);
  localStorage.clear();
  resetArcaWarningStorageForTests();
  state.enabled = true;
  state.now = MON_5PM;
  state.hosts = [{ host_id: "arca", name: "jackson's arca", status: "online" }];
  toast.dismiss();
  vi.mocked(copyText).mockReset().mockResolvedValue(undefined);
  delete (window as unknown as { omnigentDesktop?: unknown }).omnigentDesktop;
});
afterEach(() => {
  cleanup();
  toast.dismiss();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (window as unknown as { omnigentDesktop?: unknown }).omnigentDesktop;
});

describe("ArcaShutdownBanner", () => {
  // TRIUNE-FULL-AUDIT-3d669e15fde4a8
  it.skip("copies the selected command and briefly confirms it", async () => {
    render(<Banner />);
    fireEvent.click(screen.getByRole("button", { name: "Copy arca extend overnight" }));
    expect(copyText).toHaveBeenCalledWith("arca extend overnight");
    expect(await screen.findByText("Command copied")).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-53a7f352d89d6e
  it.skip("shows workweek on Wednesday and hides it Thursday", () => {
    state.now = WED_5PM;
    vi.setSystemTime(WED_5PM);
    const view = render(<Banner />);
    expect(screen.getByText("arca extend workweek")).toBeTruthy();
    state.now = THU_5PM;
    vi.setSystemTime(THU_5PM);
    view.rerender(<Banner />);
    expect(screen.queryByText("arca extend workweek")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-a7e274d0970e7f
  it.skip("shows only Not now beside desktop extend actions", async () => {
    (window as unknown as { omnigentDesktop: unknown }).omnigentDesktop = {
      kind: "electron",
      extendArca: vi.fn(),
      getDesktopFeatures: vi.fn().mockResolvedValue({ canExtendArca: true }),
    };
    render(<Banner />);
    await screen.findByRole("button", { name: "Keep running tonight" });
    expect(screen.getByRole("button", { name: "Keep running this week" })).toBeTruthy();
    expect(screen.queryByText("Run this on your laptop.")).toBeNull();
    expect(screen.queryByRole("button", { name: /Copy arca/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Not now" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Don't remind me" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-1e0705bebeeb20
  it.skip("shows copy commands when the desktop gate is disabled", async () => {
    (window as unknown as { omnigentDesktop: unknown }).omnigentDesktop = {
      kind: "electron",
      extendArca: vi.fn(),
      getDesktopFeatures: vi.fn().mockResolvedValue({ canExtendArca: false }),
    };
    render(<Banner />);
    expect(await screen.findByRole("button", { name: "Copy arca extend overnight" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Keep running tonight" })).toBeNull();
    expect(screen.getByText(/Run this on your laptop/)).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-d03c05833543b0
  it.skip("disables both desktop actions while extending", async () => {
    let finish!: (result: { ok: boolean; shutdownAt: null }) => void;
    const extendArca = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    (window as unknown as { omnigentDesktop: unknown }).omnigentDesktop = {
      kind: "electron",
      extendArca,
      getDesktopFeatures: vi.fn().mockResolvedValue({ canExtendArca: true }),
    };
    render(<Banner />);
    fireEvent.click(await screen.findByRole("button", { name: "Keep running tonight" }));
    expect(screen.getByRole("button", { name: "Keep running tonight" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("button", { name: "Keep running this week" })).toHaveProperty(
      "disabled",
      true,
    );
    await act(async () => finish({ ok: true, shutdownAt: null }));
  });

  // TRIUNE-FULL-AUDIT-1ecc8b1e512d1f
  it.skip("extends, confirms the new shutdown time, then dismisses today", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const extendArca = vi.fn().mockResolvedValue({ ok: true, shutdownAt: Date.UTC(2026, 9, 6, 1) });
    (window as unknown as { omnigentDesktop: unknown }).omnigentDesktop = {
      kind: "electron",
      extendArca,
      getDesktopFeatures: vi.fn().mockResolvedValue({ canExtendArca: true }),
    };
    render(<Banner />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Keep running tonight" }));
    expect(extendArca).toHaveBeenCalledWith("overnight");
    await act(async () => {});
    const shortTime = new Date(Date.UTC(2026, 9, 6, 1)).toLocaleString(undefined, {
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    });
    expect(screen.getByText(`Arca will keep running until ${shortTime}`)).toBeTruthy();
    expect(isDismissedToday(MON_5PM)).toBe(true);
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.queryByText(/Your Arca will shut down/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-9b8f3380213794
  it.skip("keeps a successful extension dismissed if confirmation unmounts early", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const extendArca = vi.fn().mockResolvedValue({ ok: true, shutdownAt: null });
    (window as unknown as { omnigentDesktop: unknown }).omnigentDesktop = {
      kind: "electron",
      extendArca,
      getDesktopFeatures: vi.fn().mockResolvedValue({ canExtendArca: true }),
    };
    const view = render(<Banner />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Keep running tonight" }));
    await act(async () => {});
    expect(screen.getByText("Arca will keep running")).toBeTruthy();
    expect(isDismissedToday(MON_5PM)).toBe(true);
    view.unmount();
    act(() => vi.advanceTimersByTime(2000));
    expect(isDismissedToday(MON_5PM)).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-ee9da6ec8546de
  it.skip("shows the command after desktop extend fails", async () => {
    const extendArca = vi.fn().mockResolvedValue({ ok: false, error: "Arca is offline" });
    (window as unknown as { omnigentDesktop: unknown }).omnigentDesktop = {
      kind: "electron",
      extendArca,
      getDesktopFeatures: vi.fn().mockResolvedValue({ canExtendArca: true }),
    };
    render(<Banner />);
    fireEvent.click(await screen.findByRole("button", { name: "Keep running tonight" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Arca is offline");
    expect(screen.getByRole("button", { name: "Copy arca extend overnight" })).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-4bc94a07d69eda
  it.skip("marks the shared warning only when the conversation becomes visible", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    render(<Banner />);
    expect(isWarnedToday(state.now)).toBe(false);

    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(isWarnedToday(state.now)).toBe(true));
  });

  // TRIUNE-FULL-AUDIT-8195be51580440
  it.skip("does not mark a new day when a sleeping tab wakes before its banner updates", () => {
    render(<Banner />);
    expect(isWarnedToday(MON_5PM)).toBe(true);
    toast.dismiss();

    vi.setSystemTime(TUE_9AM);
    fireEvent(document, new Event("visibilitychange"));
    expect(isWarnedToday(TUE_9AM)).toBe(false);
  });
});
