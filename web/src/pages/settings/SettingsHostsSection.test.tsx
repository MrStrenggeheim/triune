import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Host } from "@/hooks/useHosts";
import { authenticatedFetch } from "@/lib/identity";
import type * as Identity from "@/lib/identity";
import { SettingsHostsSection } from "./SettingsHostsSection";

vi.mock("@/lib/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof Identity>()),
  authenticatedFetch: vi.fn(),
  getCurrentUserId: () => "local",
  resolveIdentity: async () => "local",
}));

vi.mock("./HostConnectionDialog", () => ({
  HostConnectionDialog: ({
    open,
    onOpenChange,
    host,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    host?: Host;
  }) =>
    open ? (
      <button type="button" onClick={() => onOpenChange(false)}>
        {host ? `Close connection instructions for ${host.name}` : "Close add instructions"}
      </button>
    ) : null,
}));

const laptop: Host = {
  host_id: "laptop+1",
  owner: "local",
  name: "Laptop",
  status: "online",
  os: "Linux",
  arch: "aarch64",
  version: "0.1.2",
  configured_harnesses: {
    "codex-native": true,
    codex: true,
    "native-codex": true,
    "claude-sdk": true,
    "claude-native": "needs-auth",
    "acp:custom": true,
  },
};
const desktop: Host = {
  host_id: "desktop",
  owner: "local",
  name: "Desktop",
  status: "offline",
  last_seen_at: "2026-12-20T14:00:00Z",
};
let hosts: Host[];
let deleteAttempts: string[];
let renameAttempts: string[];
let failList: boolean;
let failRename: boolean;
let reconnectBeforeRemoval: boolean;

function renderHosts(path = "/settings/hosts") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <SettingsHostsSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  hosts = [
    { ...laptop },
    { ...desktop },
    { ...laptop, host_id: "sandbox", name: "Sandbox", sandbox_provider: "modal" },
    { ...laptop, host_id: "foreign", name: "Foreign host", owner: "someone-else" },
  ];
  deleteAttempts = [];
  renameAttempts = [];
  failList = false;
  failRename = false;
  reconnectBeforeRemoval = false;
  vi.mocked(authenticatedFetch).mockReset();
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === "/v1/harnesses") {
      return Response.json({
        data: [
          {
            id: "acp:custom",
            label: "Custom",
            capabilities: { integration_mode: "acp-subprocess" },
          },
        ],
      });
    }
    if (path === "/v1/hosts") {
      return failList ? Response.json({}, { status: 503 }) : Response.json({ hosts });
    }
    const id = decodeURIComponent(path.slice("/v1/hosts/".length));
    if (init?.method === "PATCH") {
      const { name } = JSON.parse(String(init.body)) as { name: string };
      renameAttempts.push(name);
      if (failRename) return Response.json({ detail: "Rename failed" }, { status: 409 });
      hosts = hosts.map((host) => (host.host_id === id ? { ...host, name } : host));
      return Response.json(hosts.find((host) => host.host_id === id));
    }
    if (init?.method === "DELETE") {
      deleteAttempts.push(id);
      if (reconnectBeforeRemoval) {
        hosts = hosts.map((host) => (host.host_id === id ? { ...host, status: "online" } : host));
        return Response.json({ detail: "Host is online" }, { status: 409 });
      }
      hosts = hosts.filter((host) => host.host_id !== id);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request ${path}`);
  });
});

afterEach(cleanup);

describe("Hosts settings", () => {
  it("shows owned personal hosts and counts the configured gallery entries", async () => {
    const user = userEvent.setup();
    renderHosts();

    const laptopRow = await screen.findByRole("link", { name: /Laptop\s*Online/ });
    expect(within(laptopRow).getByText("Online")).toBeVisible();
    expect(await within(laptopRow).findByText("2 harnesses")).toBeInTheDocument();
    expect(laptopRow).toHaveAttribute("href", "/settings/hosts/laptop%2B1");
    const desktopRow = screen.getByRole("link", { name: /Desktop\s*Offline\s*Last seen/ });
    expect(desktopRow.querySelector("time")).toHaveAttribute("datetime", desktop.last_seen_at);
    expect(screen.queryByRole("link", { name: /Sandbox|Foreign host/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update instructions" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("button", { name: "Close add instructions" }));
    await user.click(laptopRow);
    expect(screen.getByRole("heading", { name: "Laptop" })).toBeVisible();
    expect(screen.getByText("aarch64")).toBeVisible();
    expect(screen.getByRole("link", { name: "Harnesses" })).toHaveAttribute(
      "href",
      "/settings/harnesses?host=laptop%2B1",
    );
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Update instructions" }));
    const instructions = screen.getByRole("dialog", { name: "Update instructions" });
    expect(within(instructions).getByText("triune upgrade --dry-run")).toBeVisible();
    await user.click(within(instructions).getByRole("button", { name: "Copy command" }));
    expect(await navigator.clipboard.readText()).toBe("triune upgrade --dry-run");
  });

  it.each([undefined, "invalid date"])("shows Offline when last seen is %s", async (lastSeen) => {
    const name = "A long machine name that must remain readable to a screen reader";
    hosts = [{ ...desktop, name, last_seen_at: lastSeen }];
    renderHosts();

    const row = await screen.findByRole("link", { name: new RegExp(`${name}\\s*Offline`) });
    expect(within(row).getByText("Offline")).toBeVisible();
    expect(within(row).queryByText(/Last seen/)).toBeNull();
  });

  it("retains a failed rename and shows the saved name after revisiting", async () => {
    const user = userEvent.setup();
    failRename = true;
    const view = renderHosts("/settings/hosts/laptop%2B1");
    await user.click(await screen.findByRole("button", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: "Name" });
    await user.clear(input);
    await user.type(input, " Work laptop ");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Rename failed");
    expect(input).toHaveValue(" Work laptop ");

    failRename = false;
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("heading", { name: "Work laptop" });
    expect(renameAttempts).toEqual(["Work laptop", "Work laptop"]);
    view.unmount();
    renderHosts("/settings/hosts/laptop%2B1");
    expect(await screen.findByRole("heading", { name: "Work laptop" })).toBeVisible();
  });

  it("passes the offline host to Reconnect and removes it only after confirmation", async () => {
    const user = userEvent.setup();
    renderHosts("/settings/hosts/desktop");
    await user.click(await screen.findByRole("button", { name: "Reconnect" }));
    await user.click(
      screen.getByRole("button", { name: "Close connection instructions for Desktop" }),
    );
    expect(screen.queryByRole("link", { name: "Harnesses" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update instructions" })).toBeNull();

    const remove = screen.getByRole("button", { name: "Remove" });
    await user.click(remove);
    const confirmation = screen.getByRole("alertdialog", { name: /Remove Desktop/ });
    await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));
    expect(deleteAttempts).toEqual([]);

    await user.click(remove);
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove" }),
    );
    expect(await screen.findByRole("heading", { name: "Hosts" })).toBeVisible();
    expect(screen.queryByRole("link", { name: /Desktop/ })).toBeNull();
    expect(deleteAttempts).toEqual(["desktop"]);
  });

  it("keeps the confirmation open and blocks removal after the host reconnects", async () => {
    const user = userEvent.setup();
    reconnectBeforeRemoval = true;
    renderHosts("/settings/hosts/desktop");
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    const confirmation = screen.getByRole("alertdialog");
    const confirm = within(confirmation).getByRole("button", { name: "Remove" });
    await user.click(confirm);
    expect(await within(confirmation).findByRole("alert")).toHaveTextContent("Host is online");
    await waitFor(() => expect(confirm).toBeDisabled());
    await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("link", { name: "Harnesses" })).toBeVisible();
    expect(deleteAttempts).toEqual(["desktop"]);
  });

  it("distinguishes a failed list from an empty list and allows retry", async () => {
    const user = userEvent.setup();
    failList = true;
    hosts = [];
    renderHosts();
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load hosts");
    expect(screen.queryByText("No hosts connected yet.")).toBeNull();
    failList = false;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No hosts connected yet.")).toBeVisible();
  });
});
