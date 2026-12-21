// Modified for Triune.
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Host } from "@/hooks/useHosts";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import { setOmnigentHostConfig } from "@/lib/host";
import type * as Identity from "@/lib/identity";
import { HostConnectionDialog } from "./HostConnectionDialog";

const request = vi.hoisted(() => vi.fn<typeof Identity.authenticatedFetch>());
vi.mock("@/lib/identity", async (original) => ({
  ...(await original<typeof Identity>()),
  authenticatedFetch: request,
}));
vi.mock("@/hooks/useViewerId", () => ({ useViewerId: () => "owner" }));

const hostsKey = ["hosts", { includeSandbox: false }];
let client: QueryClient;
let hosts: Host[];

function machine(hostId: string, fields: Partial<Host> = {}): Host {
  return { host_id: hostId, name: hostId, owner: "owner", status: "online", ...fields };
}

function Setup({ host }: { host?: Host }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open setup
      </button>
      <HostConnectionDialog open={open} onOpenChange={setOpen} host={host} />
    </>
  );
}

async function openSetup(host?: Host, databricks = false) {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CapabilitiesProvider info={{ ...FALLBACK_SERVER_INFO, databricks_features: databricks }}>
          <Setup host={host} />
        </CapabilitiesProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Open setup" }));
  return user;
}

async function refocusWith(rows: Host[]) {
  hosts = rows;
  const calls = request.mock.calls.length;
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await waitFor(() => {
    expect(request.mock.calls.length).toBeGreaterThan(calls);
    expect(client.isFetching()).toBe(0);
  });
}

beforeEach(() => {
  client = new QueryClient();
  hosts = [];
  request.mockReset().mockImplementation(async () => Response.json({ hosts }));
});

afterEach(() => {
  cleanup();
  client.clear();
  focusManager.setFocused(undefined);
  setOmnigentHostConfig({});
  delete window.__OMNIGENT_BASE_PATH__;
});

it.each([false, true])("copies both deployment-specific commands (Databricks: %s)", async (db) => {
  window.__OMNIGENT_BASE_PATH__ = "/private/preview";
  setOmnigentHostConfig({ cliServerUrlSuffix: "/api?o=42&label=it's" });
  const user = await openSetup(undefined, db);
  const server = `'${window.location.origin}/private/preview/api?o=42&label=it'"'"'s'`;
  await user.click(await screen.findByTestId("connect-host-copy"));
  expect(await navigator.clipboard.readText()).toBe(`triune host --server ${server}`);

  await user.click(screen.getByText("Install and connect"));
  await user.click(screen.getByTestId("install-host-copy"));
  const installCommand = await navigator.clipboard.readText();
  const installer = db ? "install_oss.sh" : "install.sh";
  expect(installCommand).toContain("bin=$(uv tool dir --bin)");
  expect(installCommand).toMatch(/^bash -eo pipefail -c /);
  expect(installCommand.endsWith(`/scripts/${installer} ${server}`)).toBe(true);
});

it("uses a fresh baseline and detects only a confirmed new personal host", async () => {
  const existing = machine("existing");
  const sleeping = machine("sleeping", { status: "offline" });
  const sandbox = machine("sandbox", { sandbox_provider: "modal" });
  const foreign = machine("other-owner", { owner: "someone-else" });
  const newcomer = machine("new host#7", { name: "New laptop" });
  client.setQueryData(hostsKey, [existing, newcomer]);
  let resolveBaseline!: (response: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveBaseline = resolve;
      }),
  );

  const user = await openSetup();
  expect(screen.queryByTestId("connect-host-command")).toBeNull();
  expect(screen.queryByRole("link", { name: "Open Harnesses" })).toBeNull();
  await act(async () => resolveBaseline(Response.json({ hosts: [existing, sleeping] })));
  await screen.findByTestId("connect-host-command");

  const previous = [existing, machine(sleeping.host_id), sandbox, foreign];
  await refocusWith(previous);
  expect(screen.queryByRole("link", { name: "Open Harnesses" })).toBeNull();
  await refocusWith([...previous, newcomer]);
  expect(screen.queryByRole("link", { name: "Open Harnesses" })).toBeNull();
  await refocusWith([...previous, newcomer]);
  const harnesses = await screen.findByRole("link", { name: "Open Harnesses" });
  expect(harnesses).toHaveAttribute("href", "/settings/harnesses?host=new%20host%237");
  expect(screen.getByRole("status")).toHaveTextContent("New laptop connected.");

  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(client.getQueryState(hostsKey)?.isInvalidated).toBe(true);
  await waitFor(() => expect(screen.getByRole("button", { name: "Open setup" })).toHaveFocus());

  await user.click(screen.getByRole("button", { name: "Open setup" }));
  await screen.findByTestId("connect-host-command");
  await refocusWith([...previous, newcomer]);
  expect(screen.queryByRole("link", { name: "Open Harnesses" })).toBeNull();
});

it("withholds the success link when two new hosts come online close together", async () => {
  await openSetup();
  await screen.findByTestId("connect-host-command");

  const first = machine("first");
  const second = machine("second");
  await refocusWith([first]);
  await refocusWith([first, second]);
  await screen.findByText(/Multiple hosts connected/);
  expect(screen.queryByRole("link", { name: "Open Harnesses" })).toBeNull();

  await refocusWith([second]);
  await refocusWith([second]);
  expect(screen.queryByRole("link", { name: "Open Harnesses" })).toBeNull();
});

it("waits for the reconnect target even when another host with the same name appears", async () => {
  const target = machine("target", { name: "Laptop", status: "offline" });
  client.setQueryData(hostsKey, [{ ...target, status: "online" }]);
  hosts = [target];
  const user = await openSetup(target);
  await screen.findByTestId("connect-host-command");
  expect(screen.getByRole("dialog", { name: "Reconnect host" })).toHaveTextContent("Laptop");

  const other = machine("different-id", { name: target.name });
  await refocusWith([target, other]);
  expect(screen.queryByRole("link", { name: "Open Harnesses" })).toBeNull();
  await refocusWith([{ ...target, status: "online" }, other]);
  const harnesses = await screen.findByRole("link", { name: "Open Harnesses" });
  expect(harnesses).toHaveAttribute("href", "/settings/harnesses?host=target");
  await user.click(harnesses);
  expect(screen.queryByRole("dialog")).toBeNull();
});
