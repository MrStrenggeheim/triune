import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type * as Registry from "@/lib/mcpRegistry";
import { beforeEach, expect, it, vi } from "vitest";
import { registryRequest, connectorSignInUrl, type RegistryService } from "@/lib/mcpRegistry";
import { VaultAccounts } from "./VaultAccounts";

vi.mock("@/lib/CapabilitiesContext", () => ({
  useServerInfo: () => ({ enabled_connections: ["mcp"] }),
}));
vi.mock("@/lib/mcpRegistry", async (orig) => ({
  ...(await orig<typeof Registry>()),
  registryRequest: vi.fn(),
}));

const service: RegistryService = {
  id: "tracker",
  title: "Tracker",
  description: "Issue tracking",
  auth: "bearer",
  connected: false,
  tools: ["read"],
  connect_provider: "bearer",
};
const account: RegistryService = {
  ...service,
  id: "a-123",
  parent_id: "tracker",
  title: "Tracker · University",
  grant_id: "grant",
};
const access = {
  tools: ["read"],
  session_id: null,
  host_id: null,
  agent_id: null,
  resource_id: null,
};
beforeEach(() => vi.resetAllMocks());

it("requires confirmation of the exact destination before sending a new key", async () => {
  const url = "https://docs.example.test/custom";
  const slot = { ...account, account_url: url };
  vi.mocked(registryRequest)
    .mockResolvedValueOnce({ data: [slot] })
    .mockResolvedValueOnce({ connected: true })
    .mockResolvedValueOnce({
      data: [{ ...slot, connected: true, access: { ...access, tools: [] } }],
    });
  render(
    <MemoryRouter>
      <VaultAccounts />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
  fireEvent.change(screen.getByLabelText(`Token for ${account.title}`), {
    target: { value: "synthetic-secret" },
  });
  const submit = screen.getByRole("button", { name: "Connect and list tools" });
  expect(submit).toBeDisabled();
  expect(registryRequest).toHaveBeenCalledOnce();
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: /Send this token to https:\/\/docs.example.test\/custom/,
    }),
  );
  fireEvent.click(submit);
  expect(await screen.findByRole("switch", { name: "read" })).not.toBeChecked();
  expect(registryRequest).toHaveBeenNthCalledWith(
    2,
    "/a-123/connection",
    expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ token: "synthetic-secret", grant_id: "grant", confirmed_url: url }),
    }),
  );
  expect(screen.queryByDisplayValue("synthetic-secret")).toBeNull();
});

it("keeps personal URLs and unauthenticated services out of the account list", async () => {
  vi.mocked(registryRequest).mockResolvedValueOnce({ data: [{ ...service, auth: "none" }] });
  render(
    <MemoryRouter>
      <VaultAccounts />
    </MemoryRouter>,
  );
  expect(await screen.findByRole("link", { name: "Manage connectors" })).toHaveAttribute(
    "href",
    "/settings/connectors",
  );
  expect(screen.queryByText("Tracker")).toBeNull();
  expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
});

it("creates a named slot and signs in to precisely that account", async () => {
  vi.mocked(registryRequest)
    .mockResolvedValueOnce({ data: [service] })
    .mockResolvedValueOnce({ id: account.id })
    .mockResolvedValueOnce({ data: [service, account] });
  render(
    <MemoryRouter>
      <VaultAccounts />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
  fireEvent.change(screen.getByLabelText("Account name"), { target: { value: "University" } });
  fireEvent.click(screen.getByRole("button", { name: "Save name" }));
  expect(await screen.findByText(account.title)).toBeInTheDocument();
  expect(registryRequest).toHaveBeenNthCalledWith(
    2,
    "/tracker/accounts",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ label: "University" }),
    }),
  );
  const url = new URL(
    connectorSignInUrl(
      { ...account, auth: "oauth", connect_provider: "mcp-tracker" },
      "/settings/vault",
    ),
    "https://fixture.test",
  );
  expect(url.pathname).toBe("/v1/connections/mcp-tracker/connect");
  expect(url.searchParams.get("account")).toBe(account.id);
  expect(url.searchParams.get("return_to")).toBe("/settings/vault");
});

it("loads usage on request and requires confirmation to remove the selected grant", async () => {
  vi.mocked(registryRequest)
    .mockResolvedValueOnce({ data: [service, { ...account, connected: true, access }] })
    .mockResolvedValueOnce([{ sequence: 1, at: 4000, tool: "read", succeeded: true }])
    .mockResolvedValueOnce({ disconnected: true })
    .mockResolvedValueOnce({ data: [service] });
  render(
    <MemoryRouter>
      <VaultAccounts query="univer" />
    </MemoryRouter>,
  );
  expect(await screen.findByText(account.title)).toBeInTheDocument();
  expect(screen.queryByText(service.title)).toBeNull();
  expect(registryRequest).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText("Recent activity"));
  expect(await screen.findByText("read · Succeeded")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  expect(registryRequest).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Remove account" }));
  await waitFor(() =>
    expect(registryRequest).toHaveBeenNthCalledWith(3, "/a-123/connection?grant_id=grant", {
      method: "DELETE",
    }),
  );
  expect(await screen.findByText("No matching connector accounts.")).toBeInTheDocument();
});
