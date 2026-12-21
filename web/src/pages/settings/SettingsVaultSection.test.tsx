import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SettingsVaultSection } from "./SettingsVaultSection";

const state = vi.hoisted(() => ({
  viewer: "test-owner" as string | null,
  active: {
    locked: false,
    entries: vi.fn(),
    verify: vi.fn(),
    recordUse: vi.fn(),
    lock: vi.fn(),
  },
}));
vi.mock("@/hooks/useViewerId", () => ({ useViewerId: () => state.viewer }));
vi.mock("@/components/VaultAccounts", () => ({ VaultAccounts: () => null }));
vi.mock("@/lib/vault", () => ({
  hasVault: async () => true,
  unlockVault: async () => state.active,
  VaultError: class extends Error {},
}));

const synthetic = "artificial fixture";
const element = (
  <TooltipProvider>
    <SettingsVaultSection />
  </TooltipProvider>
);
const button = (name: string) => screen.getByRole("button", { name });

beforeEach(() => {
  vi.useFakeTimers();
  state.viewer = "test-owner";
  state.active.locked = false;
  state.active.lock.mockImplementation(() => {
    state.active.locked = true;
  });
  state.active.entries.mockReturnValue([
    {
      id: "one",
      kind: "login",
      name: "Example",
      username: "demo",
      secret: synthetic,
      usage: [],
      url: "",
      notes: "",
      updatedAt: Date.now(),
    },
  ]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function openItem() {
  const result = render(element);
  await act(async () => {});
  fireEvent.change(screen.getByLabelText("Vault password"), { target: { value: synthetic } });
  await act(async () => {
    fireEvent.click(button("Unlock"));
  });
  fireEvent.click(screen.getByText("Example"));
  return result;
}

it("hides revealed values, rechecks the owner after a minute and discards an idle draft", async () => {
  await openItem();
  await act(async () => {
    fireEvent.click(button("Reveal Password"));
  });
  expect(screen.getByText(synthetic)).toBeVisible();
  act(() => {
    vi.advanceTimersByTime(15_000);
  });
  expect(screen.queryByText(synthetic)).toBeNull();
  act(() => {
    vi.advanceTimersByTime(46_000);
  });
  fireEvent.click(button("Reveal Password"));
  expect(screen.queryByText(synthetic)).toBeNull();
  expect(state.active.recordUse).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText("Vault password"), { target: { value: synthetic } });
  await act(async () => {
    fireEvent.click(button("Verify and reveal"));
  });
  expect(state.active.verify).toHaveBeenCalledOnce();
  expect(screen.getByText(synthetic)).toBeVisible();
  fireEvent.click(button("Edit"));
  fireEvent.change(screen.getByLabelText("New password"), { target: { value: synthetic } });
  fireEvent.keyDown(screen.getByLabelText("New password"), { key: "a" });
  act(() => {
    vi.advanceTimersByTime(300_000);
  });
  expect(state.active.lock).toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByDisplayValue(synthetic)).toBeNull();
  expect(button("Unlock")).toBeVisible();
});

it("drops a pending reveal when the viewer changes", async () => {
  const result = await openItem();
  let release!: () => void;
  state.active.recordUse.mockReturnValue(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  fireEvent.click(button("Reveal Password"));
  state.viewer = "other-owner";
  await act(async () => {
    result.rerender(
      <TooltipProvider>
        <SettingsVaultSection />
      </TooltipProvider>,
    );
  });
  expect(state.active.lock).toHaveBeenCalled();
  await act(async () => {
    release();
  });
  expect(screen.queryByText(synthetic)).toBeNull();
  expect(screen.queryByText("Example")).toBeNull();
  expect(button("Unlock")).toBeVisible();
});
