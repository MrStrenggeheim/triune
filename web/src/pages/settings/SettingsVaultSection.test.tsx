import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { setSessionVault } from "@/lib/vaultSession";
import { SettingsVaultSection } from "./SettingsVaultSection";

const state = vi.hoisted(() => ({
  viewer: "test-owner" as string | null,
  identityChanged: () => {},
  socketChanged: () => {},
  connected: true,
  migration: false,
  unlock: vi.fn(),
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
vi.mock("@/lib/identity", () => ({
  getCurrentUserId: () => state.viewer,
  subscribeIdentity: (listener: () => void) => {
    state.identityChanged = listener;
  },
}));
vi.mock("@/lib/sessionUpdatesSocket", () => ({
  sessionUpdatesSocket: {
    isConnected: () => state.connected,
    subscribeStatus: (listener: () => void) => {
      state.socketChanged = listener;
    },
  },
}));
vi.mock("@/lib/vaultLogin", () => ({
  VaultBrowserError: class extends Error {},
  startVaultLogin: state.login,
  vaultLoginAvailable: state.available,
}));
vi.mock("@/lib/vault", () => ({
  vaultStatus: async () => ({ exists: true, sync: state.migration ? "required" : "ready" }),
  unlockVault: state.unlock,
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
  state.connected = true;
  state.identityChanged();
  state.available.mockResolvedValue(true);
  state.migration = false;
  state.unlock.mockResolvedValue(state.active);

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
  setSessionVault(undefined);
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

it.each([
  ["Unlock only", false],
  ["Unlock and enable chat use", true],
] as const)("discloses migration before %s", async (action, enabled) => {
  state.migration = true;
  await act(async () => {
    render(element);
  });
  expect(screen.getByText(/encrypted storage on the server/)).toBeVisible();
  expect(state.unlock).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Vault password"), { target: { value: synthetic } });
  await act(async () => {
    fireEvent.click(button(action));
  });
  expect(state.unlock).toHaveBeenCalledWith(synthetic, enabled);
});

it("hides revealed values but keeps an idle session and draft until disconnect", async () => {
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
  await act(async () => {
    fireEvent.click(button("Reveal Password"));
  });
  expect(state.active.recordUse).toHaveBeenCalledTimes(2);
  expect(state.active.verify).not.toHaveBeenCalled();
  expect(screen.getByText(synthetic)).toBeVisible();
  fireEvent.click(button("Edit"));
  fireEvent.change(screen.getByLabelText("New password"), { target: { value: synthetic } });
  fireEvent.keyDown(screen.getByLabelText("New password"), { key: "a" });
  act(() => {
    vi.advanceTimersByTime(300_000);
  });
  expect(screen.getByDisplayValue(synthetic)).toBeVisible();
  act(() => {
    state.connected = false;
    state.socketChanged();
  });
  expect(state.active.lock).toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByDisplayValue(synthetic)).toBeNull();
  expect(button("Unlock")).toBeVisible();
});

it("shares an unlock across navigation, then locks on reconnect and manual lock", async () => {
  const view = await openItem();
  view.unmount();
  expect(state.active.lock).not.toHaveBeenCalled();
  await act(async () => {
    render(element);
  });
  expect(screen.getByText("Example")).toBeVisible();
  await act(async () => {
    state.connected = false;
    state.socketChanged();
  });
  state.active.locked = false;
  fireEvent.change(screen.getByLabelText("Vault password"), { target: { value: synthetic } });
  await act(async () => {
    fireEvent.click(button("Unlock"));
  });
  await act(async () => {
    state.connected = true;
    state.socketChanged();
  });
  expect(button("Unlock")).toBeVisible();
  state.active.locked = false;
  fireEvent.change(screen.getByLabelText("Vault password"), { target: { value: synthetic } });
  await act(async () => {
    fireEvent.click(button("Unlock"));
  });
  fireEvent.click(button("Lock"));
  expect(button("Unlock")).toBeVisible();
  expect(state.active.lock).toHaveBeenCalledTimes(3);
});

it.each(["offline", "online", "pagehide"])("locks on %s away from Settings", async (event) => {
  const view = await openItem();
  view.unmount();
  window.dispatchEvent(new Event(event));
  expect(state.active.lock).toHaveBeenCalledOnce();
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
    state.identityChanged();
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

it("confirms one account and exact website, without another password challenge", async () => {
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
  await act(async () => {
    fireEvent.click(button("Sign in once"));
  });
  expect(state.active.verify).not.toHaveBeenCalled();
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
