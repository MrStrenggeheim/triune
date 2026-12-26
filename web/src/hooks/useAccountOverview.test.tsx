// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as identity from "@/lib/identity";
import * as sessions from "@/lib/sessionsApi";
import { distinctHosts, useAccountOverview } from "./useAccountOverview";
import { useHarnessAccountMutations, useHarnessAccounts } from "./useHarnessAccounts";
import type { Host } from "./useHosts";

vi.mock("./useViewerId", () => ({ useViewerId: () => "owner" }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const first: Host = {
  host_id: "office-1",
  name: "Desktop",
  owner: "owner",
  status: "online",
  harness_accounts: true,
  configured_harnesses: { "claude-native": true, "codex-native": "binary-missing" },
};
const second = {
  ...first,
  host_id: "office-2",
  configured_harnesses: { "claude-native": "needs-auth" },
};
const useCodexOverview = () => useAccountOverview("codex-native", first.host_id);
const account = { id: "a".repeat(32), name: "Work", signed_in: true };
const path = "/v1/hosts/office-1/harnesses/codex-native/accounts";

function setup(
  hosts: Host[],
  inventory: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const fetch = vi.spyOn(identity, "authenticatedFetch").mockImplementation(async (input, init) => {
    if (input === "/v1/hosts") return Response.json({ hosts });
    if (input === "/v1/harness-identities")
      return Response.json({
        identities: [
          {
            name: "Work",
            id: "subscription",
            harness: "codex-native",
            preferred: true,
            profiles: [
              { host_id: first.host_id, account_id: account.id },
              { host_id: "offline", account_id: null },
              { host_id: "retired", account_id: account.id },
            ],
          },
        ],
      });
    return inventory(String(input), init);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function wrapper({ children }: React.PropsWithChildren) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  return { fetch, wrapper, client };
}

it("reads only the selected machine and lists only accounts linked or stored there", async () => {
  const hosts = [
    first,
    second,
    { ...first, host_id: "offline", status: "offline" as const },
    { ...first, host_id: "other", owner: "other" },
    { ...first, host_id: "legacy", harness_accounts: false },
  ];
  const { fetch, wrapper } = setup(hosts, (url) =>
    Response.json({ accounts: [{ ...account, signed_in: url === path }] }),
  );
  const { result, rerender } = renderHook(
    ({ hostId }) => useAccountOverview("codex-native", hostId),
    { wrapper, initialProps: { hostId: first.host_id } },
  );
  await waitFor(() => expect(result.current.refreshing).toBe(false));
  expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual(
    ["/v1/harness-identities", "/v1/hosts", path].sort(),
  );
  expect(result.current.inventory.host.name).toBe("Desktop · office-1");
  expect(result.current.preferredElsewhere).toBeUndefined();
  const rows = () =>
    result.current.rows.map(({ identity: linked, source }) => [
      linked?.id,
      source.accountId,
      source.signedIn,
    ]);
  expect(rows()).toEqual([["subscription", account.id, true]]);

  // The same profile ID on another machine stays a separate, unlinked profile.
  rerender({ hostId: second.host_id });
  await waitFor(() => expect(rows()).toEqual([[undefined, account.id, false]]));
  expect(result.current.preferredElsewhere?.id).toBe("subscription");

  rerender({ hostId: "offline" });
  expect(rows()).toEqual([["subscription", null, null]]);
  expect(result.current.inventory.host.status).toBe("offline");
  for (const hostId of ["other", "legacy", "retired"]) {
    rerender({ hostId });
    expect(result.current.supported).toBe(false);
    expect(result.current.inventory.host.status).toBe("unavailable");
  }
  expect(
    fetch.mock.calls.filter(([url]) => /other|legacy|retired|offline/.test(String(url))),
  ).toEqual([]);
});

it("keeps the machine order stable across status changes", () => {
  const hosts = ["Desk 10", "desk 2", "Attic"].map((name) => ({ ...first, name, host_id: name }));
  const names = (items: Host[]) => distinctHosts(items).map(({ name }) => name);
  expect(names(hosts)).toEqual(["Attic", "desk 2", "Desk 10"]);
  hosts[2].status = "offline";
  expect(names([...hosts].reverse())).toEqual(["Attic", "desk 2", "Desk 10"]);
});

it("keeps the machine row when a fresh check finds expired or unknown CLI credentials", async () => {
  const host = { ...first, login_harnesses: ["claude"] };
  let signedIn: boolean | null = true;
  const { wrapper, client } = setup([host], (url) =>
    url === "/v1/hosts/office-1/harnesses/claude-native/accounts/default/check"
      ? Response.json({ signed_in: signedIn })
      : Response.json({ accounts: [] }),
  );
  const { result } = renderHook(() => useAccountOverview("claude-native", first.host_id), {
    wrapper,
  });
  const group = () => result.current;
  await waitFor(() => expect(group().rows[0]?.source.signedIn).toBe(true));
  const checkProfile = vi.fn();
  signedIn = null;
  await act(() => client.invalidateQueries({ queryKey: ["machine-sign-in"] }));
  await waitFor(() => expect(group().rows[0].source.signedIn).toBeNull());
  const check = () => group().inventory.checkSignIn(null, checkProfile);
  async function expectFailedCheck(status: false | null) {
    signedIn = status;
    await act(async () => {
      await expect(check()).rejects.toThrow(status === false ? /Not signed in/ : /verify|confirm/);
    });
    await waitFor(() => expect(group().rows[0]?.source.signedIn).toBe(status));
  }
  await expectFailedCheck(false);
  await expectFailedCheck(null);
  signedIn = true;
  await act(check);
  await waitFor(() => expect(group().rows[0].source.signedIn).toBe(true));
  expect(group().rows).toHaveLength(1);
  expect(checkProfile).not.toHaveBeenCalled();
});

it("shares results with the single-machine hook and keeps links across failure, retry and disconnect", async () => {
  let failing = true;
  const { fetch, wrapper, client } = setup([first], (url) => {
    if (url === path && failing)
      return Response.json({ detail: "Inventory unavailable" }, { status: 503 });
    return Response.json({ accounts: url === path ? [account] : [] });
  });
  const { result } = renderHook(
    () => ({
      overview: useAccountOverview("codex-native", first.host_id),
      single: useHarnessAccounts(first.host_id, "codex-native", false),
    }),
    { wrapper },
  );
  const chip = () => result.current.overview.rows[0].source;
  await waitFor(() => expect(result.current.overview.refreshing).toBe(false));
  expect(chip()).toMatchObject({
    accountId: account.id,
    error: "Inventory unavailable",
    signedIn: null,
  });
  failing = false;
  await act(() => chip().refresh());
  await waitFor(() => expect(chip().signedIn).toBe(true));
  expect(result.current.single.data).toEqual([account]);
  const refresh = chip().refresh;
  act(() =>
    client.setQueryData(["hosts", { includeSandbox: false }], [{ ...first, status: "offline" }]),
  );
  await waitFor(() => expect(chip().host.status).toBe("offline"));
  expect(chip()).toMatchObject({
    accountId: account.id,
    account: { name: account.name },
    signedIn: null,
  });
  await act(refresh);
  expect(fetch.mock.calls.filter(([url]) => url === path)).toHaveLength(2);
});

it("ignores stale refresh callbacks and isolates cached profiles after an authority change", async () => {
  const authority = vi.spyOn(sessions, "sessionMetadataAuthority").mockReturnValue("first");
  const { fetch, wrapper } = setup([first], () =>
    Response.json({ accounts: authority() === "first" ? [account] : [] }),
  );
  const { result, rerender } = renderHook(useCodexOverview, { wrapper });
  await waitFor(() => expect(result.current.inventory.accounts).toEqual([account]));
  const previous = result.current;
  fetch.mockClear();
  authority.mockReturnValue("second");
  await act(previous.refresh);
  await act(previous.inventory.refresh);
  expect(fetch).not.toHaveBeenCalled();
  rerender();
  expect(result.current.inventory.accounts).toEqual([]);
  await waitFor(() => expect(result.current.refreshing).toBe(false));
  expect(result.current.rows[0].source.account).toBeNull();
});

it("keeps duplicate identity labels stable and the editable names and bindings intact", async () => {
  const other = { ...account, id: "b".repeat(32) };
  const { wrapper, client } = setup([first], () => Response.json({ accounts: [account, other] }));
  const { result } = renderHook(useCodexOverview, { wrapper });
  await waitFor(() => expect(result.current.refreshing).toBe(false));
  const identities = [account, other].map(({ id }, index) => ({
    ...result.current.directory.identities[0],
    id: "abcdef" + index,
    profiles: [{ host_id: first.host_id, account_id: id }],
  }));
  const setDirectory = (items: typeof identities) =>
    act(() => {
      client.setQueryData(["harness-identities", sessions.sessionMetadataAuthority()], items);
    });
  const labels = () =>
    result.current.rows.map((row) => [row.name, row.identity?.name, row.source.accountId]);
  const expected = [
    ["Work · abcdef0", "Work", account.id],
    ["Work · abcdef1", "Work", other.id],
  ];
  setDirectory(identities);
  await waitFor(() => expect(labels()).toEqual(expected));
  setDirectory([...identities].reverse());
  await waitFor(() => expect(labels()).toEqual([...expected].reverse()));
});

it("clears only the failed login even if its follow-up inventory read fails", async () => {
  const other = { ...account, id: "b".repeat(32) };
  let expired = false;
  const { wrapper } = setup([first], (url) => {
    if (url.endsWith("/check")) {
      expired = true;
      return Response.json({ signed_in: false });
    }
    if (expired) throw new Error("Disconnected");
    return Response.json({ accounts: [account, other] });
  });
  const { result } = renderHook(
    () => ({
      single: useHarnessAccounts(first.host_id, "codex-native"),
      actions: useHarnessAccountMutations(first.host_id, "codex-native"),
    }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.single.data).toEqual([account, other]));
  await expect(result.current.actions.check(account.id)).rejects.toThrow(
    "Sign in to this account.",
  );
  await waitFor(() => expect(result.current.single.isError).toBe(true));
  expect(result.current.single.data).toEqual([{ ...account, signed_in: null }, other]);
});

it.each(["dialog", "inventory"])(
  "cancels a pre-create read during %s recovery from a lost response",
  async (via) => {
    const saved = { id: "b".repeat(32), name: "Personal" };
    let committed = false;
    let staleSignal: AbortSignal | null | undefined;
    let release!: (response: Response) => void;
    const stale = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const { wrapper } = setup([first], (url, init) => {
      if (url !== path) return Response.json({ accounts: [] });
      if (init?.method === "POST") {
        committed = true;
        throw new Error("Response lost");
      }
      if (++reads === 2) {
        staleSignal = init?.signal;
        return stale;
      }
      return Response.json({ accounts: committed ? [account, saved] : [account] });
    });
    const { result } = renderHook(
      () => ({
        overview: useAccountOverview("codex-native", first.host_id),
        actions: useHarnessAccountMutations(first.host_id, "codex-native"),
      }),
      { wrapper },
    );
    const inventory = () => result.current.overview.inventory;
    await waitFor(() => expect(inventory().accounts).toEqual([account]));
    const background = inventory().refresh();
    await expect(result.current.actions.create.mutateAsync(saved.name)).rejects.toThrow(
      "Response lost",
    );
    await act(async () => {
      const recovery =
        via === "dialog" ? result.current.actions.refreshAccounts() : inventory().refresh();
      await waitFor(() => expect(staleSignal?.aborted).toBe(true));
      release(Response.json({ accounts: [account] }));
      await Promise.all([background, recovery]);
    });
    await waitFor(() => expect(inventory().accounts).toEqual([account, saved]));
    expect(reads).toBe(3);
  },
);
