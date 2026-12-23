// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as identity from "@/lib/identity";
import { useHarnessAccountMutations, useHarnessAccounts } from "./useHarnessAccounts";
import {
  labeledHarnessAccounts,
  useHarnessIdentities,
  type HarnessIdentity,
} from "./useHarnessIdentities";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function wrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

const profile = { host_id: "one/host", account_id: "a".repeat(32) };
const subscription = { harness: "codex-native", name: "Team" } as const;
const item = { ...subscription, id: "one/id", preferred: false, profiles: [profile] };

it("binds by host, harness and id even when labels match", () => {
  const accounts = [
    { id: profile.account_id, name: "Local" },
    { id: "b".repeat(32), name: "Team" },
  ];
  const renamed = { ...item, name: "Renamed" };
  expect(
    labeledHarnessAccounts(accounts, [renamed], "another", item.harness).namedAccounts,
  ).toEqual(accounts);
  expect(
    labeledHarnessAccounts(accounts, [renamed], profile.host_id, "claude-native").namedAccounts,
  ).toEqual(accounts);
  expect(
    labeledHarnessAccounts(accounts, [renamed], profile.host_id, item.harness).namedAccounts.map(
      ({ name }) => name,
    ),
  ).toEqual(["Renamed", "Team"]);
});

it("distinguishes overlapping aliases, local names and machine login independently of list order", () => {
  const accounts = [
    { id: profile.account_id, name: "Local" },
    { id: "aaaaaab" + "c".repeat(25), name: "Team" },
    { id: "d".repeat(32), name: "Codex Personal" },
  ];
  const labels = (rows: typeof accounts) =>
    labeledHarnessAccounts(rows, [item], profile.host_id, item.harness).namedAccounts.map(
      ({ name }) => name,
    );
  expect(labels(accounts)).toEqual(["Team · aaaaaaa", "Team · aaaaaab", "Codex Personal · dddddd"]);
  expect(labeledHarnessAccounts(accounts, [item], profile.host_id, item.harness).machineName).toBe(
    "Codex Personal · machine",
  );
  expect(labels([...accounts].reverse())).toEqual(labels(accounts).reverse());
});

it("uses the returned metadata for every edit and retains it on rejection", async () => {
  const fetch = vi
    .spyOn(identity, "authenticatedFetch")
    .mockResolvedValueOnce(Response.json({ identities: [] }));
  const { result } = renderHook(() => useHarnessIdentities(), { wrapper: wrapper() });
  await waitFor(() => expect(result.current.loading).toBe(false));
  const other = { host_id: "second", account_id: "b".repeat(32) };
  const linked = { ...item, profiles: [profile, other] };
  const preferred = { ...linked, preferred: true };
  const base = "/v1/harness-identities";
  const path = base + "/one%2Fid";
  const creation = { ...profile, ...subscription };
  async function verifyEdit(
    run: () => Promise<void>,
    url: string,
    method: string,
    body: object | undefined,
    updated: HarnessIdentity,
  ) {
    fetch.mockResolvedValueOnce(Response.json({ identities: [updated] }));
    await act(run);
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(url);
    expect(fetch.mock.calls.at(-1)?.[1]?.method).toBe(method);
    expect(fetch.mock.calls.at(-1)?.[1]?.body).toBe(JSON.stringify(body));
    await waitFor(() => expect(result.current.identities).toEqual([updated]));
  }
  await verifyEdit(() => result.current.create(creation), base, "POST", creation, item);
  await verifyEdit(
    () => result.current.link(item.id, other),
    path + "/profiles",
    "POST",
    other,
    linked,
  );
  await verifyEdit(
    () => result.current.update(item.id, { preferred: true }),
    path,
    "PATCH",
    { preferred: true },
    preferred,
  );
  await verifyEdit(
    () => result.current.unlink(item.id, profile.host_id),
    path + "/profiles/one%2Fhost",
    "DELETE",
    undefined,
    { ...preferred, profiles: [other] },
  );
  fetch.mockResolvedValueOnce(Response.json({ detail: "Already linked" }, { status: 409 }));
  await expect(result.current.link(item.id, other)).rejects.toThrow("Already linked");
  expect(result.current.identities[0].profiles).toEqual([other]);
});

it("checks only on request, refreshes the same inventory and surfaces failures", async () => {
  const local = { id: profile.account_id, name: "Local", signed_in: null };
  const fetch = vi
    .spyOn(identity, "authenticatedFetch")
    .mockResolvedValueOnce(Response.json({ accounts: [local] }))
    .mockResolvedValueOnce(Response.json({ signed_in: true }))
    .mockResolvedValueOnce(Response.json({ accounts: [{ ...local, signed_in: true }] }))
    .mockResolvedValueOnce(Response.json({ detail: "Login expired" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ accounts: [{ ...local, signed_in: false }] }));
  const { result } = renderHook(
    () => ({
      inventory: useHarnessAccounts(profile.host_id, item.harness),
      actions: useHarnessAccountMutations(profile.host_id, item.harness),
    }),
    { wrapper: wrapper() },
  );
  await waitFor(() => expect(result.current.inventory.data).toEqual([local]));
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(() => result.current.actions.check(local.id));
  const path = "/v1/hosts/one%2Fhost/harnesses/codex-native/accounts";
  expect(fetch.mock.calls[1]).toEqual([path + "/" + local.id + "/check", { method: "POST" }]);
  expect(fetch.mock.calls[2][0]).toBe(path);
  await waitFor(() => expect(result.current.inventory.data?.[0].signed_in).toBe(true));
  await expect(result.current.actions.check(local.id)).rejects.toThrow("Login expired");
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(fetch.mock.calls[4][0]).toBe(path);
  await waitFor(() => expect(result.current.inventory.data?.[0].signed_in).toBe(false));
});
