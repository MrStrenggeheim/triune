// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HarnessAccount, HarnessAccountHarness } from "@/hooks/useHarnessAccounts";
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
};
const ACCOUNT = { id: "0123456789abcdef0123456789abcdef", name: "Fixture account" };
const PATH = "/v1/hosts/fixture%2Fhost/harnesses/codex-native/accounts";
let accounts: HarnessAccount[];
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

function renderAccounts(host: Host | null = HOST, harness: HarnessAccountHarness = "codex-native") {
  machines = host ? [host] : [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/settings/accounts?harness=${harness}`]}>
        <SettingsAccountsSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  accounts = [];
  refuseRemoval = false;
  identities = [];
  failLink = false;
  refreshMachine.mockReset();
  signInTarget.mockClear();
  fetch.mockReset();
  fetch.mockImplementation(async (path, options) => {
    if (String(path).startsWith(identityPath)) {
      const body = JSON.parse(String(options?.body ?? "{}"));
      if (options?.method === "POST" && path === identityPath) {
        identities = [
          {
            ...subscription,
            name: body.name,
            profiles: [{ host_id: body.host_id, account_id: body.account_id }],
          },
        ];
      } else if (options?.method === "POST") {
        if (failLink) return Response.json({ detail: "Try again" }, { status: 503 });
        identities = identities.map((item) => ({ ...item, profiles: [...item.profiles, body] }));
      } else if (options?.method === "PATCH") {
        identities = identities.map((item) => ({ ...item, ...body }));
      } else if (options?.method === "DELETE") {
        identities = identities
          .map((item) => ({
            ...item,
            profiles: item.profiles.filter((profile) => profile.host_id !== HOST.host_id),
          }))
          .filter((item) => item.profiles.length);
      }
      return Response.json({ identities });
    }
    if (path === `${PATH}/${ACCOUNT.id}/check`) {
      accounts = accounts.map((account) => ({ ...account, signed_in: true }));
      return Response.json({ signed_in: true });
    }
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
  const machineRow = (await screen.findByText("Codex Personal", { exact: true })).closest("li")!;
  expect(
    within(machineRow).getByRole("button", { name: "Preferred for new chats: Codex Personal" }),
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

  expect(await screen.findByText("Signed in")).toBeVisible();
  expect(fetch).toHaveBeenCalledWith(`${PATH}/${ACCOUNT.id}/check`, { method: "POST" });
  expect(screen.queryByRole("button", { name: `Remove ${ACCOUNT.name}` })).toBeNull();
  await user.click(screen.getByRole("button", { name: `Unlink ${ACCOUNT.name}` }));
  expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
    /Keep the profile.*last machine/,
  );
  await user.click(screen.getByRole("button", { name: "Unlink profile" }));
  expect(await screen.findByText(/Local only/)).toBeVisible();
  expect(accounts).toHaveLength(1);
  const remove = screen.getByRole("button", { name: `Remove ${ACCOUNT.name}` });
  await user.click(remove);
  const confirm = screen.getByRole("alertdialog", { name: `Remove ${ACCOUNT.name}?` });
  expect(confirm).toHaveAccessibleDescription(
    "Delete this local profile and its saved sign-in on Fixture machine only. Other machines are unaffected.",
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
  expect(screen.getByText("Codex Personal", { exact: true })).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "Add account" })).toHaveFocus());
});

it("keeps the subscription visible while offline and manages metadata without a local request", async () => {
  const user = userEvent.setup();
  identities = [subscription];
  renderAccounts({ ...HOST, status: "offline", harness_accounts: false });
  await user.click(await screen.findByRole("button", { name: "Preferred for new chats: Work" }));
  expect(screen.getByRole("button", { name: "Preferred for new chats: Work" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await user.click(screen.getByRole("button", { name: "Preferred for new chats: Codex Personal" }));
  expect(identities[0].preferred).toBe(false);
  await user.click(screen.getByRole("button", { name: "Rename Work" }));
  await user.type(screen.getByRole("textbox"), " 2");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Work 2")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Sign in to/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Unlink Work 2" }));
  await user.click(screen.getByRole("button", { name: "Unlink profile" }));
  expect(identities).toEqual([]);
  expect(fetch.mock.calls.every(([url]) => String(url).startsWith(identityPath))).toBe(true);
});

it("requires an explicit link for a same-name profile and checks only the selected machine", async () => {
  const user = userEvent.setup();
  identities = [{ ...subscription, profiles: [{ host_id: "other", account_id: ACCOUNT.id }] }];
  accounts = [{ ...ACCOUNT, name: "Work" }];
  renderAccounts();
  await user.click(await screen.findByRole("button", { name: "Link Work · work" }));
  await user.click(screen.getByTestId("accounts-profile"));
  await user.click(await screen.findByRole("menuitemradio", { name: "Work · 012345" }));
  await user.click(screen.getByRole("button", { name: "Link profile" }));
  expect(identities[0].profiles).toEqual([
    { host_id: "other", account_id: ACCOUNT.id },
    { host_id: HOST.host_id, account_id: ACCOUNT.id },
  ]);
  expect(signInTarget).not.toHaveBeenCalled();
  expect(screen.getByText("Sign-in unknown")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Check sign-in for Work" }));
  expect(await screen.findByText("Signed in")).toBeVisible();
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
  expect(fetch.mock.calls.filter(([url]) => url === PATH)).toHaveLength(1);
  act(() => {
    const key = harnessAccountStorageKey("inventory", authority, HOST.host_id, "codex-native");
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "changed" }));
  });
  await waitFor(() => expect(screen.queryByText(ACCOUNT.name)).toBeNull());
  expect(fetch.mock.calls.filter(([url]) => url === PATH)).toHaveLength(2);
});

it("keeps Claude profiles and their sign-in on the selected machine", async () => {
  fetch.mockImplementation(async (path) => {
    if (path === identityPath) return Response.json({ identities: [] });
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
  renderAccounts(null);
  await user.click(await screen.findByRole("button", { name: "Unlink Work" }));
  await user.click(screen.getByRole("button", { name: "Unlink profile" }));
  expect(await screen.findByText(/Connect a personal machine/)).toBeVisible();
  expect(fetch.mock.calls.every(([url]) => String(url).startsWith(identityPath))).toBe(true);
});

it("reuses a newly created profile on retry and opens its sign-in", async () => {
  identities = [{ ...subscription, profiles: [{ host_id: "other", account_id: ACCOUNT.id }] }];
  failLink = true;
  const user = userEvent.setup();
  renderAccounts();
  await user.click(await screen.findByRole("button", { name: "Link Work" }));
  await user.click(screen.getByRole("button", { name: "Link profile" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  failLink = false;
  await user.click(screen.getByRole("button", { name: "Link profile" }));
  expect(await screen.findByRole("dialog", { name: "Sign in to Work" })).toBeVisible();
  expect(
    fetch.mock.calls.filter(([url, options]) => url === PATH && options?.method === "POST"),
  ).toHaveLength(1);
});

it("names the machine login without creating or deleting a local profile", async () => {
  const user = userEvent.setup();
  renderAccounts();
  await user.click(await screen.findByRole("button", { name: "Rename Codex Personal" }));
  const input = screen.getByRole("textbox", { name: "Name" });
  await user.clear(input);
  await user.type(input, "Studio");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Studio")).toBeVisible();
  expect(screen.queryByText("Codex Personal")).toBeNull();
  expect(identities[0].profiles).toEqual([{ host_id: HOST.host_id, account_id: null }]);
  expect(screen.queryByRole("button", { name: /Remove Studio/ })).toBeNull();
  expect(fetch.mock.calls.filter(([url, options]) => url === PATH && options?.method)).toHaveLength(
    0,
  );
});

it("links a machine login by explicit choice and does not open a terminal", async () => {
  const user = userEvent.setup();
  identities = [{ ...subscription, profiles: [{ host_id: "other", account_id: null }] }];
  renderAccounts();
  await user.click(await screen.findByRole("button", { name: "Link Work" }));
  await user.click(screen.getByTestId("accounts-profile"));
  await user.click(await screen.findByRole("menuitemradio", { name: "Machine login" }));
  await user.click(screen.getByRole("button", { name: "Link profile" }));
  expect(identities[0].profiles).toHaveLength(2);
  expect(identities[0].profiles[1]).toEqual({ host_id: HOST.host_id, account_id: null });
  expect(screen.queryByText("Codex Personal")).toBeNull();
  expect(signInTarget).not.toHaveBeenCalled();
});

it("uses the displayed free name when Add account is submitted blank", async () => {
  const user = userEvent.setup();
  accounts = [{ ...ACCOUNT, name: "Codex Work" }];
  renderAccounts();
  await screen.findByText("Codex Work");
  await user.click(screen.getByRole("button", { name: "Add account" }));
  const dialog = within(screen.getByRole("dialog"));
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
    await user.click(await screen.findByRole("button", { name: "Sign in to Codex Personal" }));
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
  expect(await screen.findByRole("link", { name: "Set up" })).toHaveAttribute(
    "href",
    "/settings/harnesses/codex-native?host=fixture%2Fhost&tab=general",
  );
  expect(screen.queryByRole("button", { name: /Sign in to/ })).toBeNull();
});

it.each(["Machine login", "New sign-in"])(
  "links a local profile named %s without invoking the action",
  async (name) => {
    const user = userEvent.setup();
    identities = [{ ...subscription, profiles: [{ host_id: "other", account_id: null }] }];
    accounts = [{ ...ACCOUNT, name }];
    renderAccounts();
    await user.click(await screen.findByRole("button", { name: "Link Work" }));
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
    renderAccounts();
    const add = await screen.findByRole("button", { name: "Add account" });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    const dialog = within(screen.getByRole("dialog"));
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
    await user.click(add);
    const reopened = within(screen.getByRole("dialog"));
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
  await user.click(await screen.findByRole("button", { name: "Sign in to Codex Personal" }));
  expect(screen.queryByRole("textbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Interrupt sign-in" }));
  await user.click(screen.getByRole("button", { name: "Retry" }));
  // A disappearing terminal can report completion even when the CLI was cancelled.
  await user.click(screen.getByRole("button", { name: "Finish sign-in" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(refreshMachine).toHaveBeenCalledWith(HOST.host_id);
  expect(identities).toEqual([]);
  expect(screen.getByRole("button", { name: "Rename Codex Personal" })).toBeEnabled();
});
