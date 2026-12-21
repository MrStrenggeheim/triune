import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SettingsVaultSection } from "./SettingsVaultSection";

const state = vi.hoisted(() => ({
  viewer: "test-owner" as string | null,
  login: vi.fn(),
  available: vi.fn(),

  active: {
    locked: false,
    entries: vi.fn(),
    verify: vi.fn(),
    recordUse: vi.fn(),
    loginBinding: () => ({ binding: "b".repeat(64), revision: 4 }),
    lock: vi.fn(),
  },
}));
vi.mock("@/hooks/useViewerId", () => ({ useViewerId: () => state.viewer }));
vi.mock("@/components/VaultAccounts", () => ({ VaultAccounts: () => null }));
vi.mock("./VaultCommandAccess", () => ({ VaultCommandAccess: () => null }));
vi.mock("@/lib/vaultLogin", () => ({
  VaultBrowserError: class extends Error {},
  startVaultLogin: state.login,
  vaultLoginAvailable: state.available,
}));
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
  state.available.mockResolvedValue(true);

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

it("confirms one account and exact website, verifying before a sign-in request", async () => {
  const [entry] = state.active.entries();
  entry.url = "https://auth.example.test/work/login";
  const close = vi.fn();
  state.login.mockResolvedValue({ close, frame: vi.fn(() => new Promise(() => {})) });
  await openItem();
  await act(async () => {
    fireEvent.click(button("Sign in"));
  });
  expect(screen.getByText("https://auth.example.test")).toHaveTextContent(entry.url);
  expect(screen.getByText("demo")).toBeVisible();
  expect(screen.queryByText(synthetic)).toBeNull();
  fireEvent.click(button("Cancel"));
  expect(state.login).not.toHaveBeenCalled();
  expect(state.active.recordUse).not.toHaveBeenCalled();
  act(() => {
    vi.advanceTimersByTime(61_000);
  });
  await act(async () => {
    fireEvent.click(button("Sign in"));
  });
  fireEvent.click(button("Sign in once"));
  expect(state.login).not.toHaveBeenCalled();
  expect(state.active.recordUse).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Vault password"), {
    target: { value: "test passphrase" },
  });
  await act(async () => {
    fireEvent.click(button("Verify and sign in"));
  });
  expect(state.active.verify).toHaveBeenCalledWith("test passphrase");
  expect(state.active.recordUse).toHaveBeenCalledWith("one", "signIn");
  expect(state.login).toHaveBeenCalledExactlyOnceWith(
    {
      url: entry.url,
      origin: "https://auth.example.test",
      submit: true,
      binding: "b".repeat(64),
      revision: 4,
      username: "demo",
      password: synthetic,
    },
    expect.any(AbortSignal),
  );
  expect(screen.queryByText(synthetic)).toBeNull();
  expect(button("Close browser")).toBeEnabled();
  fireEvent.click(button("Close browser"));
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  ["login", ""],
  ["login", "https://wrong.test@other.test/login"],
  ["apiKey", "https://example.test/"],
])("withholds sign-in for %s with %s", async (kind, url) => {
  const [entry] = state.active.entries();
  Object.assign(entry, { kind, url });
  await openItem();
  expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
});

it("doesn’t release credentials after a stale or rejected usage write", async () => {
  state.active.entries()[0].url = "https://example.test/login";
  state.active.recordUse.mockRejectedValue(new Error(synthetic));
  await openItem();
  await act(async () => {
    fireEvent.click(button("Sign in"));
  });
  await act(async () => {
    fireEvent.click(button("Sign in once"));
  });
  expect(screen.getByRole("alert")).toBeVisible();
  expect(screen.queryByText(synthetic)).toBeNull();
  expect(state.login).not.toHaveBeenCalled();
});

it("keeps manual copy available when there is no protected server browser", async () => {
  state.active.entries()[0].url = "https://example.test/login";
  state.available.mockResolvedValue(false);
  await openItem();
  await act(async () => {
    fireEvent.click(button("Sign in"));
  });
  expect(screen.queryByRole("button", { name: "Sign in once" })).toBeNull();
  expect(screen.getByText(/private browser is unavailable/)).toBeVisible();
  fireEvent.click(button("Cancel"));
  expect(button("Copy Password")).toBeEnabled();
  expect(state.login).not.toHaveBeenCalled();
  expect(state.active.recordUse).not.toHaveBeenCalled();
});

it("aborts pending sign-in and closes a late browser session on leaving Vault", async () => {
  state.active.entries()[0].url = "https://example.test/login";
  const close = vi.fn();
  let release!: () => void;
  state.login.mockReturnValue(
    new Promise((resolve) => {
      release = () => resolve({ close });
    }),
  );
  const result = await openItem();
  await act(async () => {
    fireEvent.click(button("Sign in"));
  });
  await act(async () => {
    fireEvent.click(button("Sign in once"));
  });
  const [payload, signal] = state.login.mock.calls[0];
  expect(payload.submit).toBe(true);
  expect(signal.aborted).toBe(false);
  expect(button("Cancel request")).toBeEnabled();
  result.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => {
    release();
  });
  expect(close).toHaveBeenCalledOnce();
});
