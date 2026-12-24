// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HarnessAccount } from "@/hooks/useHarnessAccounts";
import type { HarnessIdentity } from "@/hooks/useHarnessIdentities";
import type { Host } from "@/hooks/useHosts";
import { harnessAccountStorageKey } from "@/lib/harnessAccountBinding";
import type * as Identity from "@/lib/identity";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import { MemoryRouter } from "react-router-dom";
import { SettingsAccountsSection } from "./SettingsAccountsSection";

let machines: Host[];
const refreshMachine = vi.fn();
vi.mock("@/hooks/useHosts", () => ({
  useHosts: () => ({ data: machines }),
  useRefreshHarnesses: () => ({ mutateAsync: refreshMachine }),
}));
vi.mock("@/lib/CapabilitiesContext", () => ({
  useServerInfo: () => ({ features: { harness_install: true } }),
}));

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
  configured_harnesses: { "codex-native": true },
};
const LAPTOP = { ...HOST, host_id: "laptop", name: "Laptop" };
const ACCOUNT = { id: "0123456789abcdef0123456789abcdef", name: "Fixture account" };
const PATH = "/v1/hosts/fixture%2Fhost/harnesses/codex-native/accounts";
const CLAUDE_CHECK = "/v1/hosts/fixture%2Fhost/harnesses/claude-native/accounts/default/check";
const OTHER_PATH = "/v1/hosts/laptop/harnesses/claude-native/accounts";
let accounts: HarnessAccount[];
let laptopAccounts: HarnessAccount[];
let refuseRemoval: boolean;
let failLink: boolean;
let identities: HarnessIdentity[];
const identityPath = "/v1/harness-identities";
const subscription: HarnessIdentity = {
  id: "work",
  name: "Work",
  harness: "codex-native",
  preferred: false,
  profiles: [{ host_id: HOST.host_id, account_id: ACCOUNT.id }],
};

function renderAccounts(...hosts: Host[]) {
  return renderHarness("codex-native", ...hosts);
}

function renderHarness(harness: string, ...hosts: Host[]) {
  machines = hosts;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings/harnesses"]}>
        <SettingsAccountsSection harnessId={harness} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

type User = ReturnType<typeof userEvent.setup>;

async function accountRow(name: string) {
  const menu = await screen.findByRole("button", { name: `Actions for ${name}` });
  return within(menu.closest("li")!);
}

async function action(user: User, label: string, name: string | RegExp) {
  await user.click(await screen.findByRole("button", { name: `Actions for ${label}` }));
  await user.click(await screen.findByRole("menuitem", { name }));
}

async function addAccount(user: User, machine?: string) {
  const add = await screen.findByRole("button", { name: "Add account" });
  await waitFor(() => expect(add).toBeEnabled());
  await user.click(add);
  const dialog = within(screen.getByRole("dialog", { name: "Add account" }));
  if (machine) await user.click(dialog.getByRole("button", { name: machine }));
  return within(await screen.findByRole("dialog", { name: "Add account" }));
}

async function linkWork(user: User) {
  const row = await accountRow("Work");
  await user.click(row.getByRole("button", { name: "Fixture machine · Not linked · Link" }));
}

beforeEach(() => {
  laptopAccounts = [];
  accounts = [];
  refuseRemoval = false;
  identities = [];
  failLink = false;
  refreshMachine.mockReset();
  refreshMachine.mockImplementation(async (id) => machines.find((host) => host.host_id === id));
  signInTarget.mockClear();
  fetch.mockReset();
  fetch.mockImplementation(async (path, options) => {
    if (path === CLAUDE_CHECK && options?.method === "POST")
      return Response.json({ signed_in: true });
    if (String(path).startsWith(identityPath)) {
      const body = JSON.parse(String(options?.body ?? "{}"));
      if (options?.method === "POST" && path === identityPath) {
        identities = [
          {
            ...subscription,
            name: body.name,
            harness: body.harness,
            profiles: [{ host_id: body.host_id, account_id: body.account_id }],
          },
        ];
      } else if (options?.method === "POST") {
        if (failLink) return Response.json({ detail: "Try again" }, { status: 503 });
        identities = identities.map((item) =>
          path === `${identityPath}/${item.id}/profiles`
            ? { ...item, profiles: [...item.profiles, body] }
            : item,
        );
      } else if (options?.method === "PATCH") {
        identities = identities.map((item) =>
          path === `${identityPath}/${item.id}` ? { ...item, ...body } : item,
        );
      } else if (options?.method === "DELETE") {
        identities = identities
          .map((item) => ({
            ...item,
            profiles: item.profiles.filter(
              (profile) =>
                path !==
                `${identityPath}/${item.id}/profiles/${encodeURIComponent(profile.host_id)}`,
            ),
          }))
          .filter((item) => item.profiles.length);
      }
      return Response.json({ identities });
    }
    if (!options?.method) {
      if (path === PATH) return Response.json({ accounts });
      if (path === OTHER_PATH) return Response.json({ accounts: laptopAccounts });
      if (
        path === "/v1/hosts/fixture%2Fhost/harnesses/claude-native/accounts" ||
        path === "/v1/hosts/laptop/harnesses/codex-native/accounts"
      )
        return Response.json({ accounts: [] });
    }
    if (path === `${PATH}/${ACCOUNT.id}/check`) {
      accounts = accounts.map((account) => ({ ...account, signed_in: true }));
      return Response.json({ signed_in: true });
    }
    if ((path === PATH || path === OTHER_PATH) && options?.method === "POST") {
      const { name } = JSON.parse(String(options.body)) as { name: string };
      const saved = { ...ACCOUNT, name };
      if (path === PATH) accounts = [saved];
      else laptopAccounts = [saved];
      return Response.json(saved, { status: 201 });
    }
    if (path === `${PATH}/${ACCOUNT.id}` && options?.method === "DELETE") {
      if (refuseRemoval) return Response.json({ detail: "Profile in use" }, { status: 409 });
      accounts = [];
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${String(path)}`);
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it("creates a named profile on this machine, opens its login, and confirms removal", async () => {
  const user = userEvent.setup();
  renderAccounts(HOST);
  const machineRow = await accountRow("Codex Personal");
  expect(
    machineRow.getByRole("button", { name: "Preferred for new chats: Codex Personal" }),
  ).toHaveAttribute("aria-pressed", "false");
  const add = await addAccount(user);
  await user.type(add.getByRole("textbox", { name: "Name" }), ACCOUNT.name);
  await user.click(add.getByRole("button", { name: "Add account" }));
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
  await user.click(screen.getByRole("button", { name: "Cancel" }));

  const row = await accountRow(ACCOUNT.name);
  const signIn = row.getByRole("button", { name: "Fixture machine · Sign-in unknown · Sign in" });
  await user.click(signIn);
  await user.click(screen.getByRole("button", { name: "Finish sign-in" }));
  const status = await row.findByLabelText("Fixture machine · Signed in");
  await waitFor(() => expect(status).toHaveFocus());
  expect(fetch).toHaveBeenCalledWith(`${PATH}/${ACCOUNT.id}/check`, { method: "POST" });
  await user.click(row.getByRole("button", { name: `Actions for ${ACCOUNT.name}` }));
  expect(screen.queryByRole("menuitem", { name: /Remove/ })).toBeNull();
  await user.click(screen.getByRole("menuitem", { name: "Unlink" }));
  expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
    /Keep the profile.*last machine/,
  );
  await user.click(screen.getByRole("button", { name: "Unlink profile" }));
  await waitFor(() => expect(identities).toEqual([]));
  expect(accounts).toHaveLength(1);
  await action(user, ACCOUNT.name, "Remove");
  const confirm = screen.getByRole("alertdialog", { name: `Remove ${ACCOUNT.name}?` });
  expect(confirm).toHaveAccessibleDescription(
    "Delete this profile and its saved sign-in only on Fixture machine.",
  );
  await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
  expect(screen.getByText(ACCOUNT.name)).toBeVisible();
  expect(fetch).not.toHaveBeenCalledWith(`${PATH}/${ACCOUNT.id}`, { method: "DELETE" });

  refuseRemoval = true;
  await action(user, ACCOUNT.name, "Remove");
  const reopen = screen.getByRole("alertdialog", { name: `Remove ${ACCOUNT.name}?` });
  await user.click(within(reopen).getByRole("button", { name: "Remove account" }));
  expect(await within(reopen).findByRole("alert")).toHaveTextContent(
    "This account is still in use.",
  );
  expect(accounts).toHaveLength(1);

  refuseRemoval = false;
  await user.click(within(reopen).getByRole("button", { name: "Remove account" }));
  await waitFor(() => expect(screen.queryByText(ACCOUNT.name)).toBeNull());
  expect(fetch).toHaveBeenCalledWith(`${PATH}/${ACCOUNT.id}`, { method: "DELETE" });
  expect(screen.getByText("Codex Personal", { exact: true })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "Add account" })).toHaveFocus());
});

it("keeps the subscription visible while offline and manages metadata without a local request", async () => {
  const user = userEvent.setup();
  identities = [subscription];
  renderAccounts({ ...HOST, status: "offline", harness_accounts: false });
  const offline = await accountRow("Work");
  expect(offline.getByText(/Offline/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Add account" })).toBeDisabled();
  await user.click(offline.getByRole("button", { name: "Preferred for new chats: Work" }));
  expect(screen.getByRole("button", { name: "Preferred for new chats: Work" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await user.click(offline.getByRole("button", { name: "Preferred for new chats: Work" }));
  expect(identities[0].preferred).toBe(false);
  await action(user, "Work", "Rename");
  await user.type(screen.getByRole("textbox"), " 2");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Work 2")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Sign in|Link$/ })).toBeNull();
  await action(user, "Work 2", "Unlink");
  await user.click(screen.getByRole("button", { name: "Unlink profile" }));
  expect(identities).toEqual([]);
  expect(fetch.mock.calls.every(([url]) => String(url).startsWith(identityPath))).toBe(true);
});

it("sets and clears the star without changing the same-name preference in another harness", async () => {
  const user = userEvent.setup();
  const other: HarnessIdentity = {
    ...subscription,
    id: "other",
    harness: "claude-native",
    preferred: true,
  };
  identities = [subscription, other];
  renderAccounts({ ...HOST, status: "offline" });
  const star = await screen.findByRole("button", { name: "Preferred for new chats: Work" });
  expect(star).toHaveAttribute("aria-pressed", "false");
  await user.click(star);
  await waitFor(() => expect(star).toHaveAttribute("aria-pressed", "true"));
  expect(identities).toEqual([{ ...subscription, preferred: true }, other]);
  await user.click(star);
  await waitFor(() => expect(star).toHaveAttribute("aria-pressed", "false"));
  expect(identities).toEqual([subscription, other]);
  expect(screen.queryByRole("heading")).toBeNull();
});

it("requires an explicit link for a same-name profile and checks only the selected machine", async () => {
  const user = userEvent.setup();
  identities = [{ ...subscription, profiles: [{ host_id: "other", account_id: ACCOUNT.id }] }];
  accounts = [{ ...ACCOUNT, name: "Work" }];
  renderAccounts(HOST);

  const local = await accountRow("Work · Fixture machine");
  expect(local.getByText("Work")).toBeVisible();
  expect(screen.queryByText("Work · Fixture machine")).toBeNull();
  expect(
    local.getByRole("button", { name: "Fixture machine · Sign-in unknown · Sign in" }),
  ).toBeVisible();
  const row = await accountRow("Work");
  expect(identities[0].profiles).toHaveLength(1);
  await user.click(row.getByRole("button", { name: "Fixture machine · Not linked · Link" }));
  await user.click(screen.getByTestId("accounts-profile"));
  await user.click(await screen.findByRole("menuitemradio", { name: "Work · 012345" }));
  await user.click(screen.getByRole("button", { name: "Link profile" }));
  expect(identities[0].profiles).toEqual([
    { host_id: "other", account_id: ACCOUNT.id },
    { host_id: HOST.host_id, account_id: ACCOUNT.id },
  ]);
  expect(signInTarget).not.toHaveBeenCalled();
  const linked = await accountRow("Work");
  expect(linked.queryByRole("button", { name: /Check sign-in/ })).toBeNull();
  await action(user, "Work", "Check sign-in on Fixture machine");
  expect(await linked.findByLabelText("Fixture machine · Signed in")).toBeVisible();
  expect(fetch).toHaveBeenCalledWith(`${PATH}/${ACCOUNT.id}/check`, { method: "POST" });
  expect(screen.queryByRole("menu")).toBeNull();
});

it("keeps duplicate subscriptions distinct for sign-in, preference and rename", async () => {
  const user = userEvent.setup();
  const secondId = "abcdef0123456789abcdef0123456789";
  accounts = [ACCOUNT, { ...ACCOUNT, id: secondId }];
  const first = { ...subscription, id: "111111aa" };
  const second = {
    ...subscription,
    id: "222222bb",
    profiles: [{ host_id: HOST.host_id, account_id: secondId }],
  };
  identities = [first, second];
  renderAccounts(HOST);
  await accountRow("Work · 111111");
  const row = await accountRow("Work · 222222");
  await user.click(
    await row.findByRole("button", { name: "Fixture machine · Sign-in unknown · Sign in" }),
  );
  expect(signInTarget).toHaveBeenLastCalledWith({
    hostId: HOST.host_id,
    slug: "codex",
    accountId: secondId,
  });
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(row.getByRole("button", { name: "Preferred for new chats: Work · 222222" }));
  expect(identities).toEqual([first, { ...second, preferred: true }]);
  await action(user, "Work · 222222", "Rename");
  const input = screen.getByRole("textbox", { name: "Name" });
  expect(input).toHaveValue("Work");
  await user.type(input, " team");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(identities).toEqual([first, { ...second, preferred: true, name: "Work team" }]);
  await accountRow("Work");
  await accountRow("Work team");
});

it("replaces a stale signed-in status with a direct sign-in action after verification", async () => {
  const user = userEvent.setup();
  accounts = [{ ...ACCOUNT, signed_in: true }];
  renderAccounts(HOST);
  const row = await accountRow(ACCOUNT.name);
  expect(row.getByLabelText("Fixture machine · Signed in")).toBeVisible();
  fetch.mockImplementationOnce(async () => {
    accounts = [{ ...ACCOUNT, signed_in: false }];
    return Response.json({ signed_in: false });
  });
  await action(user, ACCOUNT.name, "Check sign-in");
  expect(await row.findByRole("alert")).toBeVisible();
  expect(
    await row.findByRole("button", { name: "Fixture machine · Not signed in · Sign in" }),
  ).toBeVisible();
  expect(row.queryByLabelText("Fixture machine · Signed in")).toBeNull();
  expect(signInTarget).not.toHaveBeenCalled();
});

it.each(["claude", "codex"] as const)(
  "checks and renews the linked %s machine login without creating a profile",
  async (slug) => {
    const user = userEvent.setup();
    const harness = `${slug}-native` as const;
    identities = [
      {
        ...subscription,
        harness,
        id: "personal",
        name: "Personal",
        profiles: [{ host_id: HOST.host_id, account_id: null }],
      },
      { ...subscription, harness },
    ];
    renderHarness(harness, {
      ...HOST,
      login_harnesses: [slug],
      configured_harnesses: { [harness]: true },
    });
    const row = await accountRow("Personal");
    const signedIn = "Fixture machine · Signed in";
    expect(await row.findByLabelText(signedIn)).toBeVisible();
    if (slug === "claude") fetch.mockRejectedValueOnce(new Error("Check unavailable"));
    else refreshMachine.mockRejectedValueOnce(new Error("Check unavailable"));
    await action(user, "Personal", "Check sign-in");
    expect(await row.findByRole("alert")).toHaveTextContent("Check unavailable");
    expect(row.queryByLabelText(signedIn)).toBeNull();
    expect(signInTarget).not.toHaveBeenCalled();
    const star = screen.getByRole("button", { name: "Preferred for new chats: Work" });
    await user.click(star);
    await waitFor(() => expect(star).toHaveAttribute("aria-pressed", "true"));
    expect(row.getByRole("button", { name: /Sign-in unknown · Sign in/ })).toBeVisible();
    await action(user, "Personal", "Sign in again");
    expect(signInTarget).toHaveBeenLastCalledWith({
      hostId: HOST.host_id,
      slug,
      accountId: undefined,
    });
    refreshMachine.mockResolvedValueOnce({ configured_harnesses: { [harness]: true } });
    await user.click(screen.getByRole("button", { name: "Finish sign-in" }));
    expect(await row.findByLabelText(signedIn)).toBeVisible();
    if (slug === "codex") expect(refreshMachine.mock.calls).toEqual(Array(2).fill([HOST.host_id]));
    expect(
      fetch.mock.calls.filter(([, options]) => options?.method === "POST").map(([url]) => url),
    ).toEqual(slug === "claude" ? Array(3).fill(CLAUDE_CHECK) : []);
  },
);

it("offers a retry for an inconclusive Claude probe without adding a second machine login", async () => {
  const user = userEvent.setup();
  const normal = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (path, options) =>
    path === CLAUDE_CHECK
      ? Response.json({ detail: "Couldn’t verify login" }, { status: 502 })
      : normal(path, options),
  );
  renderHarness("claude-native", {
    ...HOST,
    login_harnesses: ["claude"],
    configured_harnesses: { "claude-native": "auth-probe-failed" },
  });
  const row = await accountRow("Claude Personal");
  expect(row.getByRole("button", { name: /Sign-in unknown · Sign in/ })).toBeVisible();
  await action(user, "Claude Personal", "Check sign-in");
  expect(await row.findByRole("alert")).toHaveTextContent(/verify/);
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(signInTarget).not.toHaveBeenCalled();
});

it("keeps a failed profile check unknown when the inventory repeats a stale positive", async () => {
  const user = userEvent.setup();
  accounts = [{ ...ACCOUNT, signed_in: true }];
  renderAccounts(HOST);
  const row = await accountRow(ACCOUNT.name);
  fetch.mockResolvedValueOnce(Response.json({ detail: "Unavailable" }, { status: 503 }));
  await action(user, ACCOUNT.name, "Check sign-in");
  expect(await row.findByRole("alert")).toBeVisible();
  expect(row.getByRole("button", { name: /Sign-in unknown · Sign in/ })).toBeVisible();
  await action(user, ACCOUNT.name, "Check sign-in");
  expect(await row.findByLabelText("Fixture machine · Signed in")).toBeVisible();
});

it("blocks a stale rename until the replacement profile is explicitly chosen", async () => {
  const user = userEvent.setup();
  accounts = [ACCOUNT];
  renderAccounts(HOST);
  await action(user, ACCOUNT.name, "Rename");
  const save = screen.getByRole("button", { name: "Save" });
  expect(save).toBeEnabled();
  const replacement = { ...ACCOUNT, id: "abcdef0123456789abcdef0123456789" };
  accounts = [replacement];
  act(() => {
    const key = harnessAccountStorageKey(
      "inventory",
      sessionMetadataAuthority(),
      HOST.host_id,
      "codex-native",
    );
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "changed" }));
  });
  await waitFor(() => expect(save).toBeDisabled());
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(identities).toEqual([]);
  await action(user, ACCOUNT.name, "Rename");
  await user.type(screen.getByRole("textbox", { name: "Name" }), " team");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(identities).toEqual([
    {
      ...subscription,
      name: `${ACCOUNT.name} team`,
      profiles: [{ host_id: HOST.host_id, account_id: replacement.id }],
    },
  ]);
});

it("refreshes the matching inventory on a change from another tab", async () => {
  accounts = [ACCOUNT];
  renderAccounts(HOST);
  expect(await screen.findByText(ACCOUNT.name)).toBeVisible();
  accounts = [];
  const authority = sessionMetadataAuthority();
  act(() => {
    const key = harnessAccountStorageKey("inventory", authority, HOST.host_id, "claude-native");
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "changed" }));
  });
  expect(fetch.mock.calls.filter(([url]) => url === PATH)).toHaveLength(1);
  act(() => {
    const key = harnessAccountStorageKey("inventory", authority, HOST.host_id, "codex-native");
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "changed" }));
  });
  await waitFor(() => expect(screen.queryByText(ACCOUNT.name)).toBeNull());
  expect(fetch.mock.calls.filter(([url]) => url === PATH)).toHaveLength(2);
});

it("loads only the selected harness across machines and routes sign-in to the right profile", async () => {
  accounts = [{ ...ACCOUNT, signed_in: true }];
  laptopAccounts = [{ ...ACCOUNT, signed_in: false }];
  const user = userEvent.setup();
  renderHarness("claude-native", HOST, LAPTOP);

  await screen.findByText(ACCOUNT.name);
  expect(fetch.mock.calls.some(([url]) => String(url).includes("codex-native"))).toBe(false);
  expect(screen.queryByRole("button", { name: ACCOUNT.name })).toBeNull();
  expect(screen.queryByText(/Machine login|Local only|Details/)).toBeNull();
  expect(screen.queryByLabelText(/Details/)).toBeNull();
  expect(screen.getAllByRole("button", { name: "Add account" })).toHaveLength(1);
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("button", { name: /^(Harness|Machine):/ })).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("menuitem")).toBeNull();
  expect(screen.queryByRole("button", { name: /Check sign-in/ })).toBeNull();

  const laptop = await accountRow(ACCOUNT.name);
  const link = laptop.getByRole("button", { name: "Fixture machine · Not linked · Link" });
  const signIn = laptop.getByRole("button", { name: "Laptop · Not signed in · Sign in" });
  expect(link).toHaveTextContent(/^Fixture machine[ ·]*Link$/);
  expect(signIn).toHaveTextContent(/^Laptop[ ·]*Sign in$/);
  await user.click(signIn);
  expect(signInTarget).toHaveBeenLastCalledWith({
    hostId: LAPTOP.host_id,
    slug: "claude",
    accountId: ACCOUNT.id,
  });
});

it("creates and signs in only on the chosen harness and machine", async () => {
  const user = userEvent.setup();
  renderHarness("claude-native", { ...HOST, name: LAPTOP.name }, LAPTOP);
  const dialog = await addAccount(user, "Laptop · laptop");
  const suggestion = dialog.getByRole("textbox", { name: "Name" }).getAttribute("placeholder");
  expect(suggestion).toMatch(/^Claude /);
  await user.click(dialog.getByRole("button", { name: "Add account" }));
  await screen.findByRole("dialog", { name: `Sign in to ${suggestion}` });
  expect(fetch).toHaveBeenCalledWith(OTHER_PATH, expect.objectContaining({ method: "POST" }));
  expect(accounts).toEqual([]);
  expect(identities).toEqual([
    expect.objectContaining({
      harness: "claude-native",
      name: suggestion,
      profiles: [{ host_id: LAPTOP.host_id, account_id: ACCOUNT.id }],
    }),
  ]);
  expect(signInTarget).toHaveBeenLastCalledWith({
    hostId: LAPTOP.host_id,
    slug: "claude",
    accountId: ACCOUNT.id,
  });
});

it("confirms sign-out for one named profile and keeps the linked machine and preference", async () => {
  const user = userEvent.setup();
  accounts = [{ ...ACCOUNT, signed_in: true }];
  const linked = {
    ...subscription,
    preferred: true,
    profiles: [...subscription.profiles, { host_id: LAPTOP.host_id, account_id: null }],
  };
  identities = [linked];
  renderAccounts(HOST, LAPTOP);
  const row = await accountRow("Work");
  const statusLabel = "Fixture machine · Signed in";
  const signedIn = await row.findByLabelText(statusLabel);
  expect(signedIn.closest("button, [role=button]")).toBeNull();
  await user.hover(signedIn);
  expect(await screen.findByRole("tooltip")).toHaveTextContent(statusLabel);
  await action(user, "Work", "Sign out on Fixture machine");
  const confirm = screen.getByRole("alertdialog", { name: "Sign out of Work?" });
  expect(confirm).toHaveAccessibleDescription(/Codex CLI.*Fixture machine.*profile.*links/);
  expect(confirm).not.toHaveTextContent("outside Triune");
  await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
  expect(fetch.mock.calls.filter(([, options]) => options?.method)).toEqual([]);
  await action(user, "Work", "Sign out on Fixture machine");
  fetch.mockImplementationOnce(async () => {
    accounts = [{ ...ACCOUNT, signed_in: false }];
    return Response.json({ signed_in: false });
  });
  await user.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await row.findByRole("button", { name: /Fixture machine · Not signed in/ })).toBeVisible();
  expect(row.getByLabelText("Laptop · Signed in")).toBeVisible();
  expect(identities).toEqual([linked]);
  expect(fetch.mock.calls.filter(([, options]) => options?.method)).toEqual([
    [
      `${PATH}/${ACCOUNT.id}/logout`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      },
    ],
  ]);
});

it("warns about the external CLI for the original login and surfaces a refused logout", async () => {
  const user = userEvent.setup();
  renderAccounts(HOST);
  await action(user, "Codex Personal", "Sign out");
  const confirm = screen.getByRole("alertdialog", { name: "Sign out of Codex Personal?" });
  expect(confirm).toHaveAccessibleDescription(/Codex CLI.*Fixture machine.*outside Triune/);
  fetch.mockResolvedValueOnce(Response.json({ detail: "Account in use" }, { status: 409 }));
  await user.click(within(confirm).getByRole("button", { name: "Sign out" }));
  expect(await within(confirm).findByRole("alert")).toHaveTextContent("Account in use");
  expect(fetch).toHaveBeenCalledWith(
    `${PATH}/default/logout`,
    expect.objectContaining({ method: "POST", body: JSON.stringify({ confirm: true }) }),
  );
  expect(signInTarget).not.toHaveBeenCalled();
});

it("disables confirmation when a profile is replaced during sign-out", async () => {
  const user = userEvent.setup();
  accounts = [{ ...ACCOUNT, signed_in: true }];
  renderAccounts(HOST);
  await action(user, ACCOUNT.name, "Sign out");
  const confirm = screen.getByRole("button", { name: "Sign out" });
  expect(confirm).toBeEnabled();
  accounts = [{ ...ACCOUNT, id: "a".repeat(32), signed_in: true }];
  act(() => {
    const key = harnessAccountStorageKey(
      "inventory",
      sessionMetadataAuthority(),
      HOST.host_id,
      "codex-native",
    );
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "changed" }));
  });
  await waitFor(() => expect(confirm).toBeDisabled());
  expect(fetch.mock.calls.filter(([, options]) => options?.method)).toEqual([]);
});

it("signs out the original Claude login and offers sign-in again on that machine", async () => {
  const user = userEvent.setup();
  let signedIn = true;
  const normal = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (path, options) => {
    if (path === CLAUDE_CHECK.replace("/check", "/logout")) signedIn = false;
    else if (path !== CLAUDE_CHECK) return normal(path, options);
    return Response.json({ signed_in: signedIn });
  });
  renderHarness("claude-native", {
    ...HOST,
    login_harnesses: ["claude"],
    configured_harnesses: { "claude-native": true },
  });
  const row = await accountRow("Claude Personal");
  await row.findByLabelText("Fixture machine · Signed in");
  await action(user, "Claude Personal", "Sign out");
  expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
    /Claude Code CLI.*Fixture machine.*outside Triune/,
  );
  await user.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await row.findByRole("button", { name: /Not signed in · Sign in/ })).toBeVisible();
  expect(fetch).toHaveBeenCalledWith(
    CLAUDE_CHECK.replace("/check", "/logout"),
    expect.objectContaining({ method: "POST", body: JSON.stringify({ confirm: true }) }),
  );
  expect(signInTarget).not.toHaveBeenCalled();
});

it("unlinks just the selected machine and leaves both local sign-ins alone", async () => {
  const user = userEvent.setup();
  accounts = [ACCOUNT];
  identities = [
    {
      ...subscription,
      profiles: [...subscription.profiles, { host_id: LAPTOP.host_id, account_id: null }],
    },
  ];
  renderAccounts(HOST, LAPTOP);
  await action(user, "Work", "Unlink from Laptop");
  expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
    /Laptop.*Other machines stay linked/,
  );
  await user.click(screen.getByRole("button", { name: "Unlink profile" }));
  await waitFor(() => expect(identities).toEqual([subscription]));
  const row = await accountRow("Work");
  expect(await row.findByRole("button", { name: "Laptop · Not linked · Link" })).toBeVisible();
  expect(fetch.mock.calls.filter(([, options]) => options?.method)).toEqual([
    [`${identityPath}/work/profiles/laptop`, expect.objectContaining({ method: "DELETE" })],
  ]);
});

it.each<Partial<Host>>([
  { harness_accounts: undefined },
  { owner: "another-user" },
  { status: "offline", owner: "another-user" },
  { sandbox_provider: "fixture" },
])("keeps account operations unavailable on %j", async (overrides) => {
  renderAccounts({ ...HOST, ...overrides });
  expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
  expect(await screen.findByText(/Connect a personal machine/)).toBeVisible();
  expect(fetch.mock.calls.every(([url]) => url === identityPath)).toBe(true);
});

it("unlinks the last retired machine without touching a host", async () => {
  identities = [subscription];
  const user = userEvent.setup();
  renderAccounts();
  const retired = await accountRow("Work");
  expect(retired.getByText(/Unavailable/)).toBeVisible();
  expect(retired.queryByRole("button", { name: /Sign in|Link$/ })).toBeNull();
  await action(user, "Work", "Unlink");
  await user.click(screen.getByRole("button", { name: "Unlink profile" }));
  expect(await screen.findByText(/Connect a personal machine/)).toBeVisible();
  expect(fetch.mock.calls.every(([url]) => String(url).startsWith(identityPath))).toBe(true);
});

it("reuses a newly created profile on retry and opens its sign-in", async () => {
  identities = [{ ...subscription, profiles: [{ host_id: "other", account_id: ACCOUNT.id }] }];
  failLink = true;
  const user = userEvent.setup();
  renderAccounts(HOST);
  await linkWork(user);
  await user.click(screen.getByRole("button", { name: "Link profile" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  failLink = false;
  await user.click(screen.getByRole("button", { name: "Link profile" }));
  expect(await screen.findByRole("dialog", { name: "Sign in to Work" })).toBeVisible();
  expect(
    fetch.mock.calls.filter(([url, options]) => url === PATH && options?.method === "POST"),
  ).toHaveLength(1);
});

it("allows a local star after a lost create response without repeating creation", async () => {
  const user = userEvent.setup();
  renderAccounts(HOST);
  const dialog = await addAccount(user);
  await user.type(dialog.getByRole("textbox"), ACCOUNT.name);
  fetch.mockImplementationOnce(async () => {
    accounts = [ACCOUNT];
    throw new TypeError("Response lost");
  });
  await user.click(dialog.getByRole("button", { name: "Add account" }));
  await dialog.findByText(/couldn’t confirm/i);
  await user.click(dialog.getByRole("button", { name: "Cancel" }));
  const row = await accountRow(ACCOUNT.name);
  await user.click(row.getByRole("button", { name: `Preferred for new chats: ${ACCOUNT.name}` }));
  await user.click(screen.getByRole("button", { name: "Save and continue" }));
  await user.click(await screen.findByRole("button", { name: "Set preferred" }));
  expect(identities).toEqual([{ ...subscription, name: ACCOUNT.name, preferred: true }]);
  expect(
    fetch.mock.calls.filter(([url, options]) => url === PATH && options?.method === "POST"),
  ).toHaveLength(1);
});

it("recovers a committed local promotion after a lost response without saving it twice", async () => {
  const user = userEvent.setup();
  accounts = [ACCOUNT];
  renderAccounts(HOST);
  const row = await accountRow(ACCOUNT.name);
  const star = `Preferred for new chats: ${ACCOUNT.name}`;
  await user.click(row.getByRole("button", { name: star }));
  const committed = { ...subscription, name: ACCOUNT.name };
  const sibling = {
    ...committed,
    id: "sibling",
    profiles: [{ host_id: LAPTOP.host_id, account_id: ACCOUNT.id }],
  };
  fetch.mockImplementationOnce(async () => {
    identities = [sibling, committed];
    throw new TypeError("Response lost");
  });
  await user.click(screen.getByRole("button", { name: "Save and continue" }));
  const confirm = await screen.findByRole("button", { name: "Set preferred" });
  expect(identities).toEqual([sibling, committed]);
  await user.click(confirm);
  expect(identities).toEqual([sibling, { ...committed, preferred: true }]);
  expect(
    fetch.mock.calls.filter(([url, options]) => url === identityPath && options?.method === "POST"),
  ).toHaveLength(1);
  expect(signInTarget).not.toHaveBeenCalled();
});

it("stars the existing unlinked Uni profile while the Claude machine login is missing", async () => {
  const user = userEvent.setup();
  const normal = fetch.getMockImplementation()!;
  const uni = { ...ACCOUNT, name: "Uni", signed_in: true };
  fetch.mockImplementation(async (path, options) => {
    if (path === CLAUDE_CHECK) return Response.json({ signed_in: false });
    if (path === CLAUDE_CHECK.replace("/default/check", "") && !options?.method)
      return Response.json({ accounts: [uni] });
    return normal(path, options);
  });
  renderHarness("claude-native", {
    ...HOST,
    login_harnesses: ["claude"],
    configured_harnesses: { "claude-native": "needs-auth" },
  });
  const local = await accountRow(uni.name);
  const star = "Preferred for new chats: Uni";
  await user.click(local.getByRole("button", { name: star }));
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(uni.name);
  expect(identities).toEqual([]);
  await user.click(screen.getByRole("button", { name: "Save and continue" }));
  const confirm = await screen.findByRole("button", { name: "Set preferred" });
  expect(identities).toEqual([{ ...subscription, harness: "claude-native", name: uni.name }]);
  await user.click(confirm);
  await waitFor(() =>
    expect(screen.getByRole("button", { name: star })).toHaveAttribute("aria-pressed", "true"),
  );
  expect(identities[0].preferred).toBe(true);
  expect(
    fetch.mock.calls.filter(
      ([url, options]) => String(url).endsWith("/accounts") && options?.method === "POST",
    ),
  ).toHaveLength(0);
  expect(signInTarget).not.toHaveBeenCalled();
});

it("confirms the original local profile before linking a different machine login", async () => {
  const user = userEvent.setup();
  accounts = [ACCOUNT];
  renderAccounts(HOST, LAPTOP);
  const local = await accountRow(ACCOUNT.name);
  await user.click(local.getByRole("button", { name: "Laptop · Not linked · Link" }));
  expect(identities).toEqual([]);
  await user.click(screen.getByRole("button", { name: "Save and continue" }));
  await user.click(await screen.findByTestId("accounts-profile"));
  expect(identities[0].profiles).toEqual(subscription.profiles);
  await user.click(screen.getByRole("menuitemradio", { name: "Codex Personal" }));
  await user.click(screen.getByRole("button", { name: "Link profile" }));
  expect(identities[0].profiles).toEqual([
    ...subscription.profiles,
    { host_id: LAPTOP.host_id, account_id: null },
  ]);
  expect(signInTarget).not.toHaveBeenCalled();
  expect(
    fetch.mock.calls.filter(
      ([url, options]) => options?.method && !String(url).startsWith(identityPath),
    ),
  ).toEqual([]);
});

it("names the machine login without creating or deleting a local profile", async () => {
  const user = userEvent.setup();
  renderAccounts(HOST);
  await action(user, "Codex Personal", "Rename");
  const input = screen.getByRole("textbox", { name: "Name" });
  await user.clear(input);
  await user.type(input, "Studio");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Studio")).toBeVisible();
  expect(screen.queryByText("Codex Personal")).toBeNull();
  expect(identities[0].profiles).toEqual([{ host_id: HOST.host_id, account_id: null }]);
  await user.click(screen.getByRole("button", { name: "Actions for Studio" }));
  expect(screen.queryByRole("menuitem", { name: /Remove/ })).toBeNull();
  expect(fetch.mock.calls.filter(([url, options]) => url === PATH && options?.method)).toHaveLength(
    0,
  );
});

it("links a machine login by explicit choice and does not open a terminal", async () => {
  const user = userEvent.setup();
  identities = [{ ...subscription, profiles: [{ host_id: "other", account_id: null }] }];
  renderAccounts(HOST);
  await linkWork(user);
  await user.click(screen.getByTestId("accounts-profile"));
  await user.click(await screen.findByRole("menuitemradio", { name: "Codex Personal" }));
  await user.click(screen.getByRole("button", { name: "Link profile" }));
  expect(identities[0].profiles).toHaveLength(2);
  expect(identities[0].profiles[1]).toEqual({ host_id: HOST.host_id, account_id: null });
  expect(screen.queryByText("Codex Personal")).toBeNull();
  expect(signInTarget).not.toHaveBeenCalled();
});

it("uses the displayed free name when Add account is submitted blank", async () => {
  const user = userEvent.setup();
  accounts = [{ ...ACCOUNT, name: "Codex Work" }];
  renderAccounts(HOST);
  await screen.findByText("Codex Work");
  const dialog = await addAccount(user);
  expect(dialog.getByRole("textbox")).toHaveAttribute("placeholder", "Codex 3");
  await user.click(dialog.getByRole("button", { name: "Add account" }));
  expect(await screen.findByRole("dialog", { name: "Sign in to Codex 3" })).toBeVisible();
  expect(identities[0].name).toBe("Codex 3");
});

it.each([true, false])(
  "saves the machine alias only after verified readiness (%s)",
  async (ready) => {
    const user = userEvent.setup();
    refreshMachine.mockResolvedValue({
      configured_harnesses: { "codex-native": ready },
      gateway_inference: null,
    });
    renderAccounts({
      ...HOST,
      login_harnesses: ["codex"],
      configured_harnesses: { "codex-native": "needs-auth" },
    });
    const row = await accountRow("Codex Personal");
    await user.click(
      row.getByRole("button", { name: "Fixture machine · Not signed in · Sign in" }),
    );
    await user.type(await screen.findByRole("textbox"), "Laptop");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(signInTarget).toHaveBeenLastCalledWith({
      hostId: HOST.host_id,
      slug: "codex",
      accountId: undefined,
    });
    await user.click(screen.getByRole("button", { name: "Finish sign-in" }));
    expect(refreshMachine).toHaveBeenCalledWith(HOST.host_id);
    if (ready) {
      expect(await screen.findByText("Laptop")).toBeVisible();
      expect(identities[0].profiles[0].account_id).toBeNull();
    } else {
      expect(await screen.findByRole("alert")).toHaveTextContent(/verify/);
      expect(identities).toEqual([]);
    }
  },
);

it("opens harness setup on the correct machine when the binary is missing", async () => {
  renderAccounts({
    ...HOST,
    login_harnesses: ["codex"],
    configured_harnesses: { "codex-native": "binary-missing" },
  });
  await screen.findByRole("link", { name: "Set up" });
  const group = screen;
  expect(group.queryByText("Codex Personal")).toBeNull();
  expect(group.getByRole("link", { name: "Set up" })).toHaveAttribute(
    "href",
    "/settings/harnesses/codex-native?host=fixture%2Fhost&tab=general",
  );
  expect(group.queryByRole("button", { name: /Sign in/ })).toBeNull();
});

it.each(["Codex Personal", "New sign-in"])(
  "links a local profile named %s without invoking the action",
  async (name) => {
    const user = userEvent.setup();
    identities = [{ ...subscription, profiles: [{ host_id: "other", account_id: null }] }];
    accounts = [{ ...ACCOUNT, name }];
    renderAccounts(HOST);
    await linkWork(user);
    await user.click(screen.getByTestId("accounts-profile"));
    expect(screen.getByRole("menuitemradio", { name })).toBeVisible();
    await user.click(screen.getByRole("menuitemradio", { name: `${name} · 012345` }));
    await user.click(screen.getByRole("button", { name: "Link profile" }));
    expect(identities[0].profiles[1]).toEqual({ host_id: HOST.host_id, account_id: ACCOUNT.id });
    expect(
      fetch.mock.calls.filter(([url, options]) => url === PATH && options?.method),
    ).toHaveLength(0);
    expect(signInTarget).not.toHaveBeenCalled();
  },
);

it.each([true, false])(
  "requires an explicit choice after a lost create response (refresh fails: %s)",
  async (failRefresh) => {
    const user = userEvent.setup();
    renderAccounts(HOST);
    const dialog = await addAccount(user);
    await user.type(dialog.getByRole("textbox"), ACCOUNT.name);
    fetch.mockImplementationOnce(async (url, options) => {
      expect(url).toBe(PATH);
      expect(options?.method).toBe("POST");
      accounts = [ACCOUNT];
      throw new TypeError("Response lost");
    });
    if (failRefresh) fetch.mockRejectedValueOnce(new TypeError("Offline"));
    const submit = dialog.getByRole("button", { name: "Add account" });
    await user.click(submit);
    if (failRefresh) {
      const retry = await dialog.findByRole("button", { name: "Refresh profiles" });
      expect(dialog.getByTestId("accounts-profile")).toBeDisabled();
      await user.click(retry);
    }
    await waitFor(() => expect(dialog.getByTestId("accounts-profile")).toBeEnabled());
    expect(submit).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    const reopened = await addAccount(user);
    expect(reopened.getByRole("button", { name: "Add account" })).toBeDisabled();
    await user.click(reopened.getByTestId("accounts-profile"));
    await user.click(screen.getByRole("menuitemradio", { name: ACCOUNT.name }));
    await user.click(reopened.getByRole("button", { name: "Add account" }));
    expect(identities[0].profiles).toEqual([{ host_id: HOST.host_id, account_id: ACCOUNT.id }]);
    expect(
      fetch.mock.calls.filter(([url, options]) => url === PATH && options?.method === "POST"),
    ).toHaveLength(1);
  },
);

it("keeps a ready machine unnamed when the old login still verifies after an interrupted re-login", async () => {
  const user = userEvent.setup();
  const configured_harnesses = { "codex-native": true };
  refreshMachine.mockResolvedValue({ configured_harnesses, gateway_inference: null });
  renderAccounts({ ...HOST, login_harnesses: ["codex"], configured_harnesses });
  const row = await accountRow("Codex Personal");
  expect(row.queryByRole("button", { name: /Sign in again/ })).toBeNull();
  expect(row.getByLabelText("Fixture machine · Signed in")).toBeVisible();
  expect(signInTarget).not.toHaveBeenCalled();
  await action(user, "Codex Personal", "Sign in again");
  expect(signInTarget).toHaveBeenLastCalledWith({
    hostId: HOST.host_id,
    slug: "codex",
    accountId: undefined,
  });
  expect(screen.queryByRole("textbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Interrupt sign-in" }));
  await user.click(screen.getByRole("button", { name: "Retry" }));
  // A disappearing terminal can report completion even when the CLI was cancelled.
  await user.click(screen.getByRole("button", { name: "Finish sign-in" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(refreshMachine).toHaveBeenCalledWith(HOST.host_id);
  expect(identities).toEqual([]);
  await action(user, "Codex Personal", "Rename");
  expect(screen.getByRole("textbox")).toBeEnabled();
});
