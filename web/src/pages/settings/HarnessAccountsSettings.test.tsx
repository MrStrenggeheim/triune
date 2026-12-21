// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HarnessAccount, HarnessAccountHarness } from "@/hooks/useHarnessAccounts";
import type { Host } from "@/hooks/useHosts";
import { harnessAccountStorageKey } from "@/lib/harnessAccountBinding";
import type * as Identity from "@/lib/identity";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import { HarnessAccountsSettings } from "./HarnessAccountsSettings";

const { fetch, signInTarget } = vi.hoisted(() => ({
  fetch: vi.fn<typeof globalThis.fetch>(),
  signInTarget: vi.fn(),
}));

vi.mock("@/lib/identity", async (original) => ({
  ...(await original<typeof Identity>()),
  authenticatedFetch: fetch,
}));
vi.mock("@/hooks/useViewerId", () => ({ useViewerId: () => "local" }));
vi.mock("@/shell/HarnessLogin", () => ({
  HarnessLogin: ({
    hostId,
    slug,
    accountId,
    onExit,
  }: {
    hostId: string;
    slug: string;
    accountId: string;
    onExit: (completed: boolean) => void;
  }) => {
    signInTarget({ hostId, slug, accountId });
    return (
      <>
        <button type="button" onClick={() => onExit(false)}>
          Interrupt sign-in
        </button>
        <button type="button" onClick={() => onExit(true)}>
          Finish sign-in
        </button>
      </>
    );
  },
}));

const HOST: Host = {
  host_id: "fixture/host",
  name: "Fixture machine",
  owner: "local",
  status: "online",
  harness_accounts: true,
};
const ACCOUNT = { id: "0123456789abcdef0123456789abcdef", name: "Fixture account" };
const PATH = "/v1/hosts/fixture%2Fhost/harnesses/codex-native/accounts";
let accounts: HarnessAccount[];
let refuseRemoval: boolean;

function renderAccounts(host: Host = HOST, harness: HarnessAccountHarness = "codex-native") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <HarnessAccountsSettings host={host} harness={harness} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  accounts = [];
  refuseRemoval = false;
  signInTarget.mockClear();
  fetch.mockReset();
  fetch.mockImplementation(async (path, options) => {
    if (path === PATH && options?.method === "POST") {
      const { name } = JSON.parse(String(options.body)) as { name: string };
      const saved = { ...ACCOUNT, name };
      accounts = [saved];
      return Response.json(saved, { status: 201 });
    }
    if (path === `${PATH}/${ACCOUNT.id}` && options?.method === "DELETE") {
      if (refuseRemoval) return Response.json({ detail: "Profile in use" }, { status: 409 });
      accounts = [];
      return new Response(null, { status: 204 });
    }
    if (path === PATH) return Response.json({ accounts });
    throw new Error(`Unexpected request: ${String(path)}`);
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it("creates a named profile on this machine, opens its login, and confirms removal", async () => {
  const user = userEvent.setup();
  renderAccounts();
  const defaultRow = screen.getByText("Default", { exact: true }).closest("li")!;
  expect(
    within(defaultRow).getByRole("button", { name: "Preferred for new chats: Default" }),
  ).toHaveAttribute("aria-pressed", "true");

  await user.click(screen.getByRole("button", { name: "Add account" }));
  const add = screen.getByRole("dialog", { name: "Add account" });
  await user.type(within(add).getByRole("textbox", { name: "Name" }), ACCOUNT.name);
  await user.click(within(add).getByRole("button", { name: "Add account" }));
  expect(await screen.findByRole("dialog", { name: `Sign in to ${ACCOUNT.name}` })).toBeVisible();
  expect(fetch).toHaveBeenCalledWith(PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: ACCOUNT.name }),
  });

  expect(signInTarget).toHaveBeenLastCalledWith({
    hostId: HOST.host_id,
    slug: "codex",
    accountId: ACCOUNT.id,
  });
  await user.click(screen.getByRole("button", { name: "Interrupt sign-in" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Sign-in was interrupted.");
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await user.click(screen.getByRole("button", { name: "Interrupt sign-in" }));
  await user.click(screen.getByRole("button", { name: "Close sign-in" }));

  const signIn = await screen.findByRole("button", { name: `Sign in to ${ACCOUNT.name}` });
  await user.click(signIn);
  await user.click(screen.getByRole("button", { name: "Finish sign-in" }));
  await waitFor(() => expect(signIn).toHaveFocus());

  const remove = screen.getByRole("button", { name: `Remove ${ACCOUNT.name}` });
  await user.click(remove);
  const confirm = screen.getByRole("alertdialog", { name: `Remove ${ACCOUNT.name}?` });
  expect(confirm).toHaveAccessibleDescription(
    "This removes the profile from Triune and deletes only its saved sign-in on Fixture machine.",
  );
  await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
  expect(remove).toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalledWith(`${PATH}/${ACCOUNT.id}`, { method: "DELETE" });

  refuseRemoval = true;
  await user.click(remove);
  const reopen = screen.getByRole("alertdialog", { name: `Remove ${ACCOUNT.name}?` });
  await user.click(within(reopen).getByRole("button", { name: "Remove account" }));
  expect(await within(reopen).findByRole("alert")).toHaveTextContent(
    "This account is still in use.",
  );
  expect(accounts).toHaveLength(1);

  refuseRemoval = false;
  await user.click(within(reopen).getByRole("button", { name: "Remove account" }));
  await waitFor(() => expect(remove).not.toBeInTheDocument());
  expect(screen.getByText("Default", { exact: true })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "Add account" })).toHaveFocus());
});

it("stars a named profile for this harness and remembers Default when switched back", async () => {
  const user = userEvent.setup();
  accounts = [ACCOUNT];
  const view = renderAccounts();
  const name = `Preferred for new chats: ${ACCOUNT.name}`;
  await user.click(await screen.findByRole("button", { name }));
  expect(screen.getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
  view.unmount();

  fetch.mockImplementation(async () => Response.json({ accounts }));
  const claude = renderAccounts(HOST, "claude-native");
  expect(await screen.findByRole("button", { name })).toHaveAttribute("aria-pressed", "false");
  claude.unmount();

  renderAccounts();
  expect(await screen.findByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
  const fallback = screen.getByRole("button", { name: "Preferred for new chats: Default" });
  await user.click(fallback);
  expect(fallback).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name })).toHaveAttribute("aria-pressed", "false");
});

it("refreshes the matching inventory on a change from another tab", async () => {
  accounts = [ACCOUNT];
  renderAccounts();
  expect(await screen.findByText(ACCOUNT.name)).toBeVisible();
  accounts = [];
  const authority = sessionMetadataAuthority();
  act(() => {
    const key = harnessAccountStorageKey("inventory", authority, HOST.host_id, "claude-native");
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "changed" }));
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  act(() => {
    const key = harnessAccountStorageKey("inventory", authority, HOST.host_id, "codex-native");
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "changed" }));
  });
  await waitFor(() => expect(screen.queryByText(ACCOUNT.name)).toBeNull());
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps Claude profiles and their sign-in on the selected machine", async () => {
  fetch.mockImplementationOnce(async (path) => {
    expect(path).toBe("/v1/hosts/fixture%2Fhost/harnesses/claude-native/accounts");
    return Response.json({ accounts: [ACCOUNT] });
  });
  const user = userEvent.setup();
  renderAccounts(HOST, "claude-native");
  await user.click(await screen.findByRole("button", { name: `Sign in to ${ACCOUNT.name}` }));
  expect(signInTarget).toHaveBeenLastCalledWith({
    hostId: HOST.host_id,
    slug: "claude",
    accountId: ACCOUNT.id,
  });
});

it.each<Partial<Host>>([
  { harness_accounts: undefined },
  { owner: "another-user" },
  { status: "offline" },
  { sandbox_provider: "fixture" },
])("keeps account operations unavailable on %j", (overrides) => {
  renderAccounts({ ...HOST, ...overrides });
  expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
