// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { harnessAccountObservationKey } from "@/lib/harnessAccountBinding";
import { authenticatedFetch } from "@/lib/identity";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import type { ModelUsage } from "@/lib/types";
import { useChatStore } from "@/store/chatStore";
import { WorkbenchProvider } from "@/workbench/WorkbenchContext";
import { ConversationHeaderStatus, ConversationUsageContent } from "./ConversationHeaderStatus";

vi.mock("@/lib/identity", () => ({
  authenticatedFetch: vi.fn(),
  getCurrentUserId: () => "header-status-viewer",
  resolveIdentity: async () => "header-status-viewer",
  subscribeIdentity: () => () => {},
}));
const fetch = vi.mocked(authenticatedFetch);
const originalRefreshSessionUsage = useChatStore.getState().refreshSessionUsage;
let client: QueryClient;
const quota = {
  id: "quota-primary",
  provider: "codex",
  window: "primary",
  used_percent: 25,
  reset_at: 100,
  window_minutes: 300,
  status: "allowed",
  observed_at: 50,
  source_kind: "native" as const,
};
const usage = {
  inputTokens: 100,
  outputTokens: 20,
  totalTokens: 120,
  cacheReadInputTokens: 10,
  cacheCreationInputTokens: 0,
  totalCostUsd: 1.25,
};
const warning = {
  id: "provider-warning",
  title: "Usage limit approaching",
  message: "Provider reports a warning.",
  severity: "warning",
  category: "quota",
  source_kind: "native",
  created_at: 50,
  blocking: null,
};
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fetch.mockReset().mockResolvedValue(Response.json({ data: [], quotas: [quota] }));
  useChatStore.setState({
    refreshSessionUsage: vi.fn().mockResolvedValue(undefined),
    conversationId: "header-chat",
    tokensUsed: 100,
    contextWindow: 1000,
    sessionCostUsd: 1.25,
    sessionUsageByModel: null,
  });
});
afterEach(() => {
  cleanup();
  client.clear();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  useChatStore.setState({ refreshSessionUsage: originalRefreshSessionUsage });
});

it("expires a reported window once at its deadline without assuming a zero balance", async () => {
  vi.useFakeTimers();
  const window = { ...quota, reset_at: Date.now() / 1000 + 2 };
  fetch.mockImplementation(async () => Response.json({ data: [], quotas: [window] }));
  render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
  const button = screen.getByRole("button", { name: "Usage" });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1999);
  });
  expect(button).toHaveTextContent("25%");
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(button).not.toHaveTextContent("%");
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(button).not.toHaveTextContent("%");
});

it("keeps the confirmed Usage account selected until an idle switch completes", async () => {
  const accountId = "b".repeat(32);
  const sessionId = "account-switch-chat";
  const accountPath = `/v1/sessions/${sessionId}/harness-account`;
  let binding: string | null = null;
  let releaseRead!: () => void;
  const reading = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let confirm!: () => void;
  const pending = new Promise<void>((resolve) => {
    confirm = resolve;
  });
  fetch.mockImplementation(async (path, init) => {
    if (path === "/v1/hosts") {
      return Response.json({
        hosts: [
          {
            host_id: "host-test",
            owner: "header-status-viewer",
            status: "online",
            harness_accounts: true,
          },
        ],
      });
    }
    if (path === "/v1/hosts/host-test/harnesses/codex-native/accounts") {
      return Response.json({ accounts: [{ id: accountId, name: "Local" }] });
    }
    if (path === "/v1/harness-identities") {
      return Response.json({
        identities: [
          {
            id: "team",
            name: "Work profile",
            harness: "codex-native",
            preferred: true,
            profiles: [{ host_id: "host-test", account_id: accountId }],
          },
          {
            id: "personal",
            name: "Studio",
            harness: "codex-native",
            preferred: false,
            profiles: [{ host_id: "host-test", account_id: null }],
          },
        ],
      });
    }
    if (path === accountPath && init?.method === "PUT") {
      await pending;
      binding = JSON.parse(String(init.body)).harness_account_id;
      return Response.json({ harness_account_id: binding });
    }
    if (path === accountPath) {
      await reading;
      return Response.json({ harness_account_id: binding });
    }
    return Response.json({ data: [], quotas: [{ ...quota, reset_at: null }] });
  });
  useChatStore.setState({ conversationId: sessionId, status: "idle", sessionStatus: "running" });
  render(
    <ConversationHeaderStatus
      conversationId={sessionId}
      permissionLevel={4}
      harness="codex-native"
      hostId="host-test"
    />,
    { wrapper },
  );
  const usageButton = screen.getByRole("button", { name: "Usage" });
  await waitFor(() => expect(usageButton).toHaveTextContent("25%"));
  fireEvent.click(usageButton);
  await screen.findByText("Loading account…");
  expect(usageButton).toHaveTextContent("25%");
  expect(screen.queryByText("25% used")).toBeNull();
  await act(async () => releaseRead());
  const select = await screen.findByRole("combobox", { name: "Account" });
  await waitFor(() => expect(select).toHaveTextContent("Studio"));
  expect(select).toBeDisabled();
  act(() => useChatStore.setState({ sessionStatus: "idle" }));
  await waitFor(() => expect(select).toBeEnabled());
  fireEvent.keyDown(select, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "Work profile" }));
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(accountPath, expect.objectContaining({ method: "PUT" })),
  );
  expect(select).toHaveTextContent("Studio");
  expect(usageButton).not.toHaveTextContent("25%");
  await act(async () => confirm());
  await waitFor(() => expect(select).toHaveTextContent("Work profile"));
  expect(fetch).toHaveBeenCalledWith(
    accountPath,
    expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ harness_account_id: accountId }),
    }),
  );
  expect(usageButton).not.toHaveTextContent("25%");
});

it.each([
  ["codex-native", "codex", "Codex Personal"],
  ["claude-native", "claude", "Claude Personal"],
])(
  "clears previous %s quotas on a switch in another tab and remembers the boundary on reload",
  async (harness, provider, machineAccount) => {
    const sessionId = "reopened-account-chat";
    const accountId = "d".repeat(32);
    const accountPath = `/v1/sessions/${sessionId}/harness-account`;
    let binding: string | null = null;
    let accountReads = 0;
    let signedIn = true;
    let reported = { ...quota, provider, reset_at: null as number | null };
    fetch.mockImplementation(async (path) => {
      if (path === "/v1/hosts") {
        return Response.json({
          hosts: [
            {
              host_id: "host-test",
              owner: "header-status-viewer",
              status: "online",
              harness_accounts: true,
            },
          ],
        });
      }
      if (path === `/v1/hosts/host-test/harnesses/${harness}/accounts`) {
        return Response.json({
          accounts: [{ id: accountId, name: "Work profile", signed_in: signedIn }],
        });
      }
      if (path === accountPath) {
        accountReads++;
        return Response.json({ harness_account_id: binding });
      }
      return Response.json({ data: [], quotas: [reported] });
    });
    useChatStore.setState({ conversationId: sessionId, status: "idle", sessionStatus: "idle" });
    const header = (
      <ConversationHeaderStatus
        conversationId={sessionId}
        permissionLevel={4}
        harness={harness}
        hostId="host-test"
      />
    );
    const view = render(header, { wrapper });
    const usageButton = screen.getByRole("button", { name: "Usage" });
    fireEvent.click(usageButton);
    expect(await screen.findByRole("combobox", { name: "Account" })).toHaveTextContent(
      machineAccount,
    );
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Conversation usage" }), {
      key: "Escape",
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Conversation usage" })).toBeNull(),
    );

    binding = accountId;
    const key = harnessAccountObservationKey(sessionMetadataAuthority(), sessionId);
    const observation = JSON.stringify({ id: accountId, usageAfter: Date.now() / 1000 });
    act(() => {
      localStorage.setItem(key, observation);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: observation }));
    });
    await waitFor(() => expect(usageButton).not.toHaveTextContent("25%"));
    expect(accountReads).toBe(1);
    fireEvent.click(usageButton);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Account" })).toHaveTextContent("Work profile"),
    );
    expect(accountReads).toBe(2);
    expect(usageButton).not.toHaveTextContent("25%");

    view.unmount();
    client.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(header, { wrapper });
    await waitFor(() =>
      expect(
        fetch.mock.calls.filter(([path]) => path === `/v1/sessions/${sessionId}/runtime-notices`)
          .length,
      ).toBeGreaterThan(1),
    );
    const reloadedUsage = screen.getByRole("button", { name: "Usage" });
    expect(reloadedUsage).not.toHaveTextContent("25%");
    fireEvent.click(reloadedUsage);
    expect(await screen.findByRole("combobox", { name: "Account" })).toHaveTextContent(
      "Work profile",
    );
    expect(accountReads).toBe(3);

    reported = { ...reported, used_percent: 5, observed_at: Date.now() / 1000 + 1 };
    await act(async () => {
      await client.refetchQueries({ queryKey: ["runtime-notices"] });
    });
    await waitFor(() => expect(reloadedUsage).toHaveTextContent("5%"));
    signedIn = false;
    await act(async () => {
      await client.refetchQueries({ queryKey: ["harness-accounts"] });
    });
    await waitFor(() => expect(reloadedUsage).not.toHaveTextContent("5%"));
    expect(screen.queryByText("5% used")).toBeNull();
  },
);

it("explains missing login and keeps the previous account after a failed switch", async () => {
  const accountId = "b".repeat(32);
  fetch.mockImplementation(async (path, init) => {
    if (path === "/v1/hosts") {
      return Response.json({
        hosts: [
          {
            host_id: "host-test",
            owner: "header-status-viewer",
            status: "online",
            harness_accounts: true,
          },
        ],
      });
    }
    if (path === "/v1/hosts/host-test/harnesses/codex-native/accounts") {
      return Response.json({ accounts: [{ id: accountId, name: "Work profile" }] });
    }
    if (path === "/v1/sessions/header-chat/harness-account") {
      return init?.method === "PUT"
        ? Response.json(
            { error: { message: "Sign in to the selected harness account first" } },
            { status: 409 },
          )
        : Response.json({ harness_account_id: null });
    }
    return Response.json({ data: [], quotas: [] });
  });
  useChatStore.setState({ status: "idle", sessionStatus: "idle" });
  render(
    <ConversationHeaderStatus
      conversationId="header-chat"
      permissionLevel={4}
      harness="codex-native"
      hostId="host-test"
    />,
    { wrapper },
  );
  fireEvent.click(screen.getByRole("button", { name: "Usage" }));
  const select = await screen.findByRole("combobox", { name: "Account" });
  await waitFor(() => expect(select).toBeEnabled());
  fireEvent.keyDown(select, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "Work profile" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Settings → Harnesses");
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Account" })).toHaveTextContent("Codex Personal"),
  );
});

it.each([false, true])(
  "opens Claude Usage without quotas (named profile: %s)",
  async (hasProfile) => {
    const profilesPath = "/v1/hosts/host-test/harnesses/claude-native/accounts";
    fetch.mockImplementation(async (path) => {
      if (path === "/v1/hosts") {
        return Response.json({
          hosts: [
            {
              host_id: "host-test",
              owner: "header-status-viewer",
              status: "online",
              harness_accounts: true,
            },
          ],
        });
      }
      if (path === profilesPath) {
        return Response.json({
          accounts: hasProfile ? [{ id: "c".repeat(32), name: "Work profile" }] : [],
        });
      }
      if (path === "/v1/sessions/header-chat/harness-account") {
        return Response.json({ harness_account_id: null });
      }
      return Response.json({ data: [], quotas: [] });
    });
    useChatStore.setState({ status: "idle", sessionStatus: "idle" });
    render(
      <ConversationHeaderStatus
        conversationId="header-chat"
        permissionLevel={4}
        harness="claude-native"
        hostId="host-test"
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Usage" }));
    const popup = await screen.findByRole("dialog", { name: "Conversation usage" });
    await waitFor(() =>
      expect(fetch.mock.calls.some(([path]) => path === profilesPath)).toBe(true),
    );
    expect(within(popup).queryByRole("progressbar")).toBeNull();
    const account = await within(popup).findByRole("combobox", { name: "Account" });
    expect(account).toHaveTextContent("Claude Personal");
    if (!hasProfile) expect(account).toBeDisabled();
  },
);

it("refreshes only when both busy signals clear in the same conversation", async () => {
  const initial = useChatStore.getState();
  fetch.mockImplementation(async () =>
    Response.json({
      data: [],
      quotas: [{ ...quota, reset_at: null, used_percent: fetch.mock.calls.length * 10 }],
    }),
  );
  try {
    render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
    const button = screen.getByRole("button", { name: "Usage" });
    await waitFor(() => expect(button).toHaveTextContent("10%"));
    act(() => useChatStore.setState({ sessionStatus: "running" }));
    act(() => useChatStore.setState({ conversationId: "other", sessionStatus: "idle" }));
    act(() => useChatStore.setState({ conversationId: "header-chat" }));
    act(() => useChatStore.setState({ status: "streaming", sessionStatus: "running" }));
    act(() => useChatStore.setState({ status: "idle" }));
    expect(fetch).toHaveBeenCalledTimes(1);
    act(() => useChatStore.setState({ sessionStatus: "idle" }));
    await waitFor(() => expect(button).toHaveTextContent("20%"));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(initial.refreshSessionUsage).not.toHaveBeenCalled();
  } finally {
    act(() =>
      useChatStore.setState({
        conversationId: initial.conversationId,
        status: initial.status,
        sessionStatus: initial.sessionStatus,
      }),
    );
  }
});

it("stacks known windows shortest first with exact usage on the shared button", async () => {
  const short = { ...quota, reset_at: null, observed_at: Date.now() / 1000 };
  const week = {
    ...short,
    id: "weekly",
    window: "secondary",
    window_minutes: 10080,
    used_percent: 82,
    observed_at: short.observed_at - 3600,
  };
  fetch.mockResolvedValue(Response.json({ data: [], quotas: [week, short] }));
  render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
  const button = screen.getByRole("button", { name: "Usage" });
  await waitFor(() => expect(button).toHaveTextContent("5h7d"));
  expect(button).toHaveAccessibleDescription(/5h · 25% used.*7d · 82% used/s);
  expect(button).toHaveAccessibleDescription(/82% used · reported 1h ago/);
  expect(button).toHaveAttribute("data-variant", "ghost");
  expect(button).toHaveAttribute("data-size", "sm");
  expect(button.querySelector("svg")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(button);
  expect(screen.getAllByRole("progressbar")).toHaveLength(2);
  expect(screen.queryByText("Context")).toBeNull();
});

it("shows a single current window with its percentage and ignores unknown and expired values", async () => {
  const claude = {
    ...quota,
    id: "weekly",
    provider: "claude",
    window: "seven_day",
    window_minutes: null,
    used_percent: 0,
    reset_at: null,
  };
  fetch.mockResolvedValue(
    Response.json({
      data: [],
      quotas: [quota, claude, { ...quota, id: "unknown", reset_at: null, used_percent: null }],
    }),
  );
  render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
  const button = screen.getByRole("button", { name: "Usage" });
  await waitFor(() => expect(button).toHaveTextContent("7d0%"));
  expect(button).toHaveAttribute("data-size", "sm");
  expect(button).toHaveAccessibleDescription(/7d · 0% used/);
});

it("shows native Claude limits in the shared meters and dates them as they age", async () => {
  const now = Date.now() / 1000;
  const window = {
    provider: "claude",
    window_minutes: null,
    status: null,
    source_kind: "native",
    observed_at: now,
  };
  const reported = [
    { ...window, id: "week", window: "seven_day", used_percent: 2, reset_at: now + 90_000 },
    { ...window, id: "short", window: "five_hour", used_percent: 6, reset_at: now + 9_000 },
  ];
  useChatStore.setState({
    sessionUsageByModel: { "claude-opus-5-6": { totalCostUsd: 1.25 } as ModelUsage },
  });
  fetch.mockImplementation(async () => Response.json({ data: [], quotas: reported }));
  render(<ConversationHeaderStatus conversationId="header-chat" harness="claude-native" />, {
    wrapper,
  });
  const button = screen.getByRole("button", { name: "Usage" });
  await waitFor(() => expect(button).toHaveTextContent("5h7d"));
  expect(button).toHaveAccessibleDescription(/^Claude · 5h · 6% used\s+Claude · 7d · 2% used$/);
  fireEvent.click(button);
  expect(screen.getAllByRole("progressbar")).toHaveLength(2);
  expect(screen.queryByText(/Usage may have changed/)).toBeNull();
  const accounting = screen.getByRole("region", { name: "Session accounting" });
  expect(accounting).toHaveTextContent("Session cost$1.25 USD");
  expect(accounting).toHaveTextContent(
    "Session tokens unavailable. Claude Code sends a session cost but no token total.",
  );
  expect(screen.queryByRole("button", { name: "Token breakdown" })).toBeNull();
  expect(screen.getByRole("button", { name: "Cost by model" })).toBeVisible();
  expect(button.querySelectorAll(".bg-primary")).toHaveLength(2);

  // An idle chat keeps polling the same report; only its age changes.
  vi.useFakeTimers({ toFake: ["Date"], now: (now + 2 * 3600) * 1000 });
  try {
    await act(async () => {
      await client.refetchQueries({ queryKey: ["runtime-notices"] });
    });
    expect(screen.getAllByText("Reported 2h ago. Usage may have changed.")).toHaveLength(2);
    expect(button).toHaveAccessibleDescription(/7d · 2% used · reported 2h ago/);
    expect(button.querySelectorAll(".bg-primary")).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("explains missing native Claude limits without showing a number", async () => {
  fetch.mockImplementation(async () => Response.json({ data: [], quotas: [] }));
  const header = { conversationId: "header-chat", harness: "claude-native" };
  const { rerender } = render(<ConversationHeaderStatus {...header} />, { wrapper });
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  const button = screen.getByRole("button", { name: "Usage" });
  expect(button).not.toHaveTextContent("%");
  fireEvent.click(button);
  const limits = screen.getByRole("region", { name: "Provider quotas" });
  expect(limits).toHaveTextContent(
    "No plan limits reported yet. Claude Code sends them with its next reply",
  );
  expect(screen.queryByRole("progressbar")).toBeNull();

  rerender(<ConversationHeaderStatus {...header} nativeSubagent />);
  expect(limits).toHaveTextContent("Plan limits appear in the parent chat.");
  expect(limits).not.toHaveTextContent("next reply");
});

it("keeps Usage reachable without Notices and shows quotas before accounting", async () => {
  useChatStore.setState({ sessionUsageByModel: { model: usage } });
  render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("button", { name: /Notices:/ })).toBeNull();
  expect(
    screen.getByRole("button", { name: "Usage" }).querySelector(".lucide-gauge"),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Usage" }));
  expect(screen.queryByRole("region", { name: "Context usage" })).toBeNull();
  expect(screen.getAllByRole("region")[0]).toHaveAccessibleName("Provider quotas");
  const accounting = screen.getByRole("region", { name: "Session accounting" });
  expect(accounting).toHaveTextContent("Session cost$1.25 USD");
  expect(accounting).toHaveTextContent("Session tokens120");
  const scope = "This session, including descendants";
  expect(screen.queryByText(scope)).toBeNull();
  const info = within(accounting).getByRole("button", { name: "About session tokens" });
  expect(info.closest("dt")).toHaveTextContent("Session tokens");
  fireEvent.click(info);
  expect(screen.getByRole("dialog", { name: "About session tokens" })).toHaveTextContent(scope);
  fireEvent.click(info);
  expect(screen.queryByText(scope)).toBeNull();
  expect(screen.getByRole("button", { name: "Token breakdown" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  expect(screen.queryByText("model")).toBeNull();
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "Provider quotas" })).getByText("25% used"),
    ).toBeVisible(),
  );
  expect(screen.getByText(/Current availability unconfirmed/)).toBeVisible();
  expect(screen.getByRole("progressbar", { name: "codex primary allowance used" })).toHaveAttribute(
    "aria-valuenow",
    "25",
  );
  expect(screen.queryByText(/Provider status:/)).toBeNull();
  expect(screen.queryByText(/Observed /)).toBeNull();
  expect(screen.queryByText(/Reported window:/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Observation details" }));
  expect(screen.getByText("Provider status: allowed")).toBeVisible();
  expect(screen.getByText("Reported window: 300 minutes")).toBeVisible();
  expect(screen.getByText(/Observed /)).toBeVisible();
  expect(screen.getByText("Source: native")).toBeVisible();
  expect(screen.getAllByText(/Resets /)).toHaveLength(1);
});

it("refreshes stale observations on open and reuses fresh data on immediate reopen", async () => {
  const refreshUsage = vi.fn().mockResolvedValue(undefined);
  const original = useChatStore.getState().refreshSessionUsage;
  useChatStore.setState({ refreshSessionUsage: refreshUsage });
  try {
    vi.useFakeTimers();
    render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5010);
    });
    fetch.mockResolvedValue(Response.json({ data: [], quotas: [{ ...quota, used_percent: 45 }] }));
    fireEvent.click(screen.getByRole("button", { name: "Usage" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByText("45% used")).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(refreshUsage).toHaveBeenCalledWith("header-chat", undefined);
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Usage" }));
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    useChatStore.setState({ refreshSessionUsage: original });
  }
});

// TRIUNE-FULL-AUDIT-a94c60f62ff3e4
it.skip("fences usage feedback to its chat and forces explicit retry", async () => {
  fetch.mockImplementation(async () => Response.json({ data: [], quotas: [quota] }));
  let rejectOld!: (error: Error) => void;
  let rejectNew!: (error: Error) => void;
  const oldRead = new Promise<void>((_resolve, reject) => {
    rejectOld = reject;
  });
  const newRead = new Promise<void>((_resolve, reject) => {
    rejectNew = reject;
  });
  const refreshUsage = vi
    .fn()
    .mockReturnValueOnce(oldRead)
    .mockReturnValueOnce(newRead)
    .mockResolvedValue(undefined);
  const original = useChatStore.getState().refreshSessionUsage;
  useChatStore.setState({ refreshSessionUsage: refreshUsage });
  try {
    const view = render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Usage" }));
    expect(refreshUsage).toHaveBeenCalledTimes(1);
    view.rerender(<ConversationHeaderStatus conversationId="new-chat" />);
    fireEvent.click(screen.getByRole("button", { name: "Usage" }));
    await waitFor(() => expect(refreshUsage).toHaveBeenCalledTimes(2));
    await act(async () => rejectOld(new Error("Old chat failed")));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Usage" }));
    expect(refreshUsage).toHaveBeenCalledTimes(2);
    await act(async () => rejectNew(new Error("Current read failed")));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refreshUsage).toHaveBeenLastCalledWith("new-chat", { force: true });
  } finally {
    useChatStore.setState({ refreshSessionUsage: original });
  }
});

// TRIUNE-FULL-AUDIT-c803b52d0baddd
it.skip("does not relabel Kiro credits as dollars", () => {
  render(
    <ConversationUsageContent
      cost={50}
      usageByModel={{ model: { ...usage, totalCostUsd: 50 } }}
      quotas={[]}
      harness="kiro-native-ui"
    />,
    { wrapper },
  );

  fireEvent.click(screen.getByRole("button", { name: "Token breakdown" }));
  expect(screen.getByRole("region", { name: "Session accounting" })).not.toHaveTextContent("$");
  expect(screen.queryByText(/USD/)).toBeNull();
  expect(screen.getByText("No provider quota observation available.")).toBeVisible();
});

// TRIUNE-FULL-AUDIT-a9a5114077afee
it.skip("sums recorded model totals once and discloses exact token buckets without recomputing them", () => {
  const { rerender } = render(
    <ConversationUsageContent
      cost={0.84}
      usageByModel={{
        main: {
          ...usage,
          inputTokens: 136000,
          outputTokens: 12000,
          cacheReadInputTokens: 96000,
          cacheCreationInputTokens: null,
          totalTokens: 148000,
          totalCostUsd: 0.84,
        },
        descendant: { ...usage, totalTokens: 2000, totalCostUsd: 0 },
      }}
      quotas={[]}
    />,
    { wrapper },
  );
  const accounting = screen.getByRole("region", { name: "Session accounting" });
  expect(accounting).toHaveTextContent("Session tokens150K");
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "32");
  fireEvent.click(screen.getByRole("button", { name: "Token breakdown" }));
  const main = screen.getByRole("heading", { name: "main" }).parentElement!;
  expect(
    within(main)
      .getAllByRole("term")
      .map((row) => row.textContent),
  ).toEqual(["Input", "Output", "Cache read", "Total", "Cost"]);
  expect(
    within(main)
      .getAllByRole("definition")
      .map((row) => row.textContent),
  ).toEqual(["136,000", "12,000", "96,000", "148,000", "$0.84 USD"]);
  const descendant = screen.getByRole("heading", { name: "descendant" }).parentElement!;
  expect(within(descendant).getByText("Cache write")).toBeVisible();
  expect(within(descendant).getByText("$0.00 USD")).toBeVisible();

  rerender(
    <ConversationUsageContent
      cost={0.84}
      usageByModel={{ main: { ...usage, totalTokens: 148001 } }}
      quotas={[]}
    />,
  );
  // Background updates retain an open disclosure and expose the exact recorded total.
  expect(screen.getByRole("button", { name: "Token breakdown" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  expect(screen.getByText("148,001")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Token breakdown" }));
  expect(screen.queryByText("148,001")).toBeNull();
});

// TRIUNE-FULL-AUDIT-90e8502bf88bf3
it.skip.each([null, -1, NaN, Infinity, -Infinity])(
  "omits unknown or invalid accounting and quota fields (%s)",
  (value) => {
    const unknownUsage: ModelUsage = {
      inputTokens: value,
      outputTokens: value,
      totalTokens: value,
      cacheReadInputTokens: value,
      cacheCreationInputTokens: value,
      totalCostUsd: value,
    };
    render(
      <ConversationUsageContent
        cost={value}
        usageByModel={{ unknown: unknownUsage }}
        quotas={[
          {
            ...quota,
            used_percent: value,
            reset_at: value,
            window_minutes: value,
            observed_at: value ?? NaN,
          },
        ]}
      />,
      { wrapper },
    );

    expect(screen.getByText("Session accounting unavailable.")).toBeVisible();
    expect(screen.getByText("Usage unknown")).toBeVisible();
    expect(screen.queryByRole("progressbar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Token breakdown" }));
    expect(screen.queryByText("Total")).toBeNull();
    expect(screen.queryByText("Cost")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Observation details" }));
    expect(screen.getByText("Observation time unavailable")).toBeVisible();
    expect(screen.queryByText(/Reported window:/)).toBeNull();
    expect(document.body).not.toHaveTextContent(/NaN|Infinity|Invalid Date|USD|Resets/);
  },
);

// TRIUNE-FULL-AUDIT-59eb7c14e4509c
it.skip("retains valid zero values, including unused quotas, cache and session cost", () => {
  render(
    <ConversationUsageContent
      cost={0}
      usageByModel={{
        zero: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          totalCostUsd: 0,
        },
      }}
      quotas={[{ ...quota, used_percent: 0, window_minutes: 0, reset_at: 0, observed_at: 0 }]}
    />,
    { wrapper },
  );

  expect(screen.getByRole("region", { name: "Session accounting" })).toHaveTextContent(
    "Session cost$0.00 USDSession tokens0",
  );
  for (const bar of screen.getAllByRole("progressbar")) {
    expect(bar).toHaveAttribute("aria-valuenow", "0");
    expect(bar).toHaveAttribute("aria-valuetext", "0% used");
  }
  expect(screen.getByText("Current availability unconfirmed")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Token breakdown" }));
  const model = screen.getByRole("heading", { name: "zero" }).parentElement!;
  expect(
    within(model)
      .getAllByRole("definition")
      .map((row) => row.textContent),
  ).toEqual(["0", "0", "0", "0", "0", "$0.00 USD"]);
  fireEvent.click(screen.getByRole("button", { name: "Observation details" }));
  expect(screen.getByText("Reported window: 0 minutes")).toBeVisible();
  expect(screen.getByText(/Observed /)).toBeVisible();
});

// TRIUNE-FULL-AUDIT-d18bbba98ebe61
it.skip("does not invent totals from partial buckets or overflowing arithmetic", () => {
  const view = render(
    <ConversationUsageContent
      cost={null}
      usageByModel={{ partial: { ...usage, totalTokens: null } }}
      quotas={[]}
    />,
    { wrapper },
  );

  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.queryByText("Session tokens")).toBeNull();
  expect(screen.queryByText("Session cost")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Token breakdown" }));
  expect(screen.getByText("Cache read")).toBeVisible();
  expect(screen.queryByText("Total")).toBeNull();

  view.rerender(
    <ConversationUsageContent
      cost={null}
      usageByModel={{
        one: { ...usage, totalTokens: Number.MAX_VALUE },
        two: { ...usage, totalTokens: Number.MAX_VALUE },
      }}
      quotas={[]}
    />,
  );
  expect(screen.queryByText("Session tokens")).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(document.body).not.toHaveTextContent(/NaN|Infinity/);
});

// TRIUNE-FULL-AUDIT-8fc96e11d44ab7
it.skip("keeps quota observations separate, marks only past resets unconfirmed and uses percent used everywhere", () => {
  vi.spyOn(Date, "now").mockReturnValue(1000_000);
  render(
    <ConversationUsageContent
      cost={null}
      usageByModel={null}
      quotas={[
        quota,
        {
          ...quota,
          id: "secondary",
          window: "weekly",
          used_percent: 80,
          reset_at: 2000,
          source_kind: "sdk",
        },
        {
          ...quota,
          id: "unknown",
          provider: "other",
          window: "unconfirmed",
          used_percent: 101,
          reset_at: null,
          status: "healthy",
        },
      ]}
    />,
    { wrapper },
  );
  expect(screen.getByRole("progressbar", { name: "codex primary allowance used" })).toHaveAttribute(
    "aria-valuetext",
    "25% used",
  );
  expect(screen.getByRole("progressbar", { name: "codex weekly allowance used" })).toHaveAttribute(
    "aria-valuetext",
    "80% used",
  );
  expect(screen.getAllByText("Current availability unconfirmed")).toHaveLength(1);
  expect(screen.getAllByText(/Resets /)).toHaveLength(2);
  expect(screen.getByText("Usage unknown")).toBeVisible();
  expect(screen.queryByRole("progressbar", { name: /other/ })).toBeNull();
  expect(screen.queryByText(/Provider status:/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Observation details" }));
  expect(screen.getByText("Provider status: healthy")).toBeVisible();
  expect(screen.getAllByText(/Observed /)).toHaveLength(3);
  expect(screen.getAllByText("Source: sdk")).toHaveLength(1);
  expect(screen.getAllByText(/Resets /)).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Observation details" }));
  expect(screen.queryByText(/Provider status:/)).toBeNull();
});

it("keeps Usage read-only, retries failures and renders only known observation fields", async () => {
  fetch.mockResolvedValueOnce(
    Response.json({ detail: "private-provider-detail" }, { status: 500 }),
  );
  const secretQuota = {
    ...quota,
    access_token: "private-provider-detail",
    raw_headers: { authorization: "private-provider-detail" },
  };
  render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Usage" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not refresh usage.");
  expect(document.body).not.toHaveTextContent("private-provider-detail");
  fetch.mockResolvedValueOnce(Response.json({ data: [], quotas: [secretQuota] }));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByRole("progressbar", { name: "codex primary allowance used" });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Observation details" }));
  expect(document.body).not.toHaveTextContent("private-provider-detail");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(
    fetch.mock.calls.every(
      ([url, options]) =>
        url === "/v1/sessions/header-chat/runtime-notices" && options?.method === undefined,
    ),
  ).toBe(true);
});

it("does not fetch or expose Usage without read permission", async () => {
  render(<ConversationHeaderStatus conversationId="header-chat" permissionLevel={0} />, {
    wrapper,
  });
  await act(async () => {});
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Usage" })).toBeNull();
});

// TRIUNE-FULL-AUDIT-48df4b6e9ddb58
it.skip.each([401, 403])(
  "hides cached observations after access is revoked (%s)",
  async (status) => {
    render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
    fireEvent.click(screen.getByRole("button", { name: "Usage" }));
    await screen.findByRole("progressbar", { name: "codex primary allowance used" });
    fetch.mockResolvedValueOnce(Response.json({ detail: "Permission denied" }, { status }));
    await act(async () => {
      await client.refetchQueries({ queryKey: ["runtime-notices"] });
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Usage" })).toBeNull());
    expect(screen.queryByRole("dialog", { name: "Conversation usage" })).toBeNull();
  },
);

it("keeps notice dismissal UI-only and opens the captured conversation's Agent CLI", async () => {
  fetch.mockResolvedValue(Response.json({ data: [warning], quotas: [quota] }));
  const openView = vi.fn();
  render(
    <WorkbenchProvider value={{ openView, openConversation: vi.fn() }}>
      <ConversationHeaderStatus conversationId="notice-header-chat" />
    </WorkbenchProvider>,
    { wrapper },
  );
  fireEvent.click(await screen.findByRole("button", { name: "Notices: 1" }));
  expect(screen.getByText("Provider reports a warning.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Open Agent CLI" }));
  expect(openView).toHaveBeenCalledExactlyOnceWith({
    kind: "agent-terminal",
    conversationId: "notice-header-chat",
    title: "Agent CLI",
  });
  fireEvent.click(screen.getByRole("button", { name: "Notices: 1" }));
  fireEvent.click(screen.getByRole("button", { name: `Dismiss ${warning.title}` }));
  await waitFor(() => expect(screen.queryByRole("button", { name: /Notices:/ })).toBeNull());
  expect(screen.getByRole("button", { name: "Usage" })).toBeVisible();
  expect(fetch.mock.calls.every(([, options]) => options?.method === undefined)).toBe(true);
});

// TRIUNE-FULL-AUDIT-3b396623a97d26
it.skip("closes inactive popovers and never displays another conversation's cached accounting", async () => {
  const view = render(<ConversationHeaderStatus conversationId="header-chat" />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Usage" }));
  expect(screen.getByText("$1.25")).toBeVisible();
  view.rerender(<ConversationHeaderStatus conversationId="header-chat" active={false} />);
  expect(screen.queryByRole("dialog", { name: "Conversation usage" })).toBeNull();
  view.rerender(<ConversationHeaderStatus conversationId="header-chat" active />);
  expect(screen.queryByRole("dialog", { name: "Conversation usage" })).toBeNull();
  view.rerender(<ConversationHeaderStatus conversationId="other-header-chat" />);
  fireEvent.click(screen.getByRole("button", { name: "Usage" }));
  expect(screen.queryByText("$1.25")).toBeNull();

  await act(async () => {});
});
