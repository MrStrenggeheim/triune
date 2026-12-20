// Modified for Triune.
import { Toaster } from "@/components/ui/sonner";
import { toast } from "@/lib/notifications";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { McpRegistryConnections, McpRegistryPicker } from "./McpRegistry";
import { authorizeRegistryService, registryRequest } from "@/lib/mcpRegistry";

vi.mock("@/lib/mcpRegistry", () => ({
  registryRequest: vi.fn(),
  authorizeRegistryService: vi.fn(),
}));

const service = {
  id: "tracker",
  title: "Work tracker",
  description: "Read work tickets",
  auth: "bearer",
  connected: false,
  tools: ["read_ticket"],
  connect_provider: "bearer",
};

beforeEach(() => {
  toast.dismiss();
  render(<Toaster />);
  vi.resetAllMocks();
});

describe("MCP account connections", () => {
  it("offers discovery without implying an account connection for public services", async () => {
    vi.mocked(registryRequest).mockResolvedValueOnce({
      data: [{ ...service, auth: "none", connected: true }],
    });
    render(<McpRegistryConnections />);
    expect(await screen.findByRole("button", { name: "Test connection" })).toBeEnabled();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });
  // TRIUNE-FULL-AUDIT-1c602b2cfd3ee1
  it.skip.each(["github", "databricks"])(
    "links shared %s accounts to their provider controls",
    async (auth) => {
      vi.mocked(registryRequest).mockResolvedValue({ data: [{ ...service, auth }] });
      render(<McpRegistryConnections />);
      expect(
        await screen.findByRole("link", { name: "Manage account in Sandbox Integrations" }),
      ).toHaveAttribute("href", "/settings/integrations");
    },
  );

  it("saves a personal token, clears it, and tests the connected service", async () => {
    vi.mocked(registryRequest)
      .mockResolvedValueOnce({ data: [service] })
      .mockResolvedValueOnce({ connected: true })
      .mockResolvedValueOnce({ data: [{ ...service, connected: true }] })
      .mockResolvedValueOnce({ tools: ["read_ticket"] });
    render(<McpRegistryConnections />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    const input = screen.getByLabelText("Token for Work tracker");
    expect(input.getAttribute("type")).toBe("password");
    fireEvent.change(input, { target: { value: "test-personal-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));
    await screen.findByText("Connected");
    expect(screen.queryByLabelText("Token for Work tracker")).toBeNull();
    expect(registryRequest).toHaveBeenCalledWith(
      "/tracker/connection",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ token: "test-personal-token" }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Tool discovery succeeded. Tools: read_ticket. Individual calls may require additional permissions.",
    );
  });

  it("shows a connection failure and keeps the account controls usable", async () => {
    vi.mocked(registryRequest)
      .mockResolvedValueOnce({ data: [{ ...service, connected: true }] })
      .mockRejectedValueOnce(new Error("Reconnect your account"));
    render(<McpRegistryConnections />);
    fireEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Reconnect your account");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Disconnect" })).not.toBeDisabled(),
    );
  });
});

describe("MCP service selection", () => {
  // TRIUNE-FULL-AUDIT-7aa4739faa5de4
  it.skip("shows selected services and toggles membership without disconnecting the account", async () => {
    vi.mocked(registryRequest).mockResolvedValue({
      data: [
        service,
        { ...service, id: "connected", title: "Connected tracker", connected: true },
        { ...service, id: "attached", title: "Attached tracker", connected: true },
      ],
    });
    const toggle = vi.fn();
    render(<McpRegistryPicker attached={["attached"]} onToggle={toggle} busy={false} />);
    const selected = await screen.findByRole("switch", { name: "Attached tracker" });
    expect(selected).toBeChecked();
    expect(screen.getByRole("switch", { name: "Work tracker" })).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: "Connected tracker" }));
    fireEvent.click(selected);
    expect(toggle.mock.calls).toEqual([
      ["connected", true],
      ["attached", false],
    ]);
    expect(registryRequest).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "Manage connectors" })).toHaveAttribute(
      "href",
      "/settings/connectors",
    );
  });

  // TRIUNE-FULL-AUDIT-37cfcb52678c1b
  it.skip("reports a sign-in starting and finishing to its owner", async () => {
    const oauth = { ...service, auth: "oauth" };
    vi.mocked(registryRequest).mockResolvedValueOnce({ data: [oauth] });
    let complete!: () => void;
    vi.mocked(authorizeRegistryService).mockReturnValue(
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
    );
    const onAuthorizingChange = vi.fn();
    render(
      <McpRegistryPicker
        attached={[]}
        onToggle={vi.fn()}
        busy={false}
        onAuthorizingChange={onAuthorizingChange}
      />,
    );
    fireEvent.click(await screen.findByRole("switch", { name: "Work tracker" }));
    await waitFor(() => expect(onAuthorizingChange).toHaveBeenLastCalledWith(true));

    vi.mocked(registryRequest).mockResolvedValue({ data: [{ ...oauth, connected: true }] });
    complete();
    await waitFor(() => expect(onAuthorizingChange).toHaveBeenLastCalledWith(false));
  });

  // TRIUNE-FULL-AUDIT-d2f33edcef2bcd
  it.skip("reports the sign-in as over when its owner unmounts mid-popup", async () => {
    const oauth = { ...service, auth: "oauth" };
    vi.mocked(registryRequest).mockResolvedValue({ data: [oauth] });
    vi.mocked(authorizeRegistryService).mockReturnValue(new Promise<void>(() => {}));
    const onAuthorizingChange = vi.fn();
    const { unmount } = render(
      <McpRegistryPicker
        attached={[]}
        onToggle={vi.fn()}
        busy={false}
        onAuthorizingChange={onAuthorizingChange}
      />,
    );
    fireEvent.click(await screen.findByRole("switch", { name: "Work tracker" }));
    await waitFor(() => expect(onAuthorizingChange).toHaveBeenLastCalledWith(true));

    unmount();
    expect(onAuthorizingChange).toHaveBeenLastCalledWith(false);
  });

  // TRIUNE-FULL-AUDIT-feb1d450257227
  it.skip("finishes sign-in before enabling a service", async () => {
    const oauth = { ...service, auth: "oauth" };
    vi.mocked(registryRequest).mockResolvedValueOnce({ data: [oauth] });
    let complete!: () => void;
    vi.mocked(authorizeRegistryService).mockReturnValue(
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
    );
    const toggle = vi.fn();
    render(<McpRegistryPicker attached={[]} onToggle={toggle} busy={false} />);
    fireEvent.click(await screen.findByRole("switch", { name: "Work tracker" }));
    expect(toggle).not.toHaveBeenCalled();
    expect(screen.getByRole("switch")).not.toBeChecked();
    expect(screen.getByRole("switch")).toBeDisabled();
    vi.mocked(registryRequest).mockResolvedValue({ data: [{ ...oauth, connected: true }] });
    complete();
    await waitFor(() => expect(toggle).toHaveBeenCalledWith("tracker", true));
  });

  it("keeps a service unchecked after OAuth cancellation and allows retry", async () => {
    vi.mocked(registryRequest).mockResolvedValue({ data: [{ ...service, auth: "oauth" }] });
    vi.mocked(authorizeRegistryService).mockRejectedValue(new Error("Sign-in cancelled"));
    const toggle = vi.fn();
    render(<McpRegistryPicker attached={[]} onToggle={toggle} busy={false} />);
    fireEvent.click(await screen.findByRole("switch", { name: "Work tracker" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign-in cancelled");
    expect(screen.getByRole("switch")).not.toBeChecked();
    expect(screen.getByRole("switch")).not.toBeDisabled();
    expect(toggle).not.toHaveBeenCalled();
  });

  it("reconnects an attached service without creating a duplicate attachment", async () => {
    const oauth = { ...service, auth: "oauth" };
    vi.mocked(registryRequest)
      .mockResolvedValueOnce({ data: [oauth] })
      .mockResolvedValue({ data: [{ ...oauth, connected: true }] });
    vi.mocked(authorizeRegistryService).mockResolvedValue();
    const toggle = vi.fn();
    render(<McpRegistryPicker attached={["tracker"]} onToggle={toggle} busy={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
    await screen.findByText("Connected");
    expect(toggle).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-2e8773382c1b66
  it.skip("allows removing disconnected or unavailable services and protects custom server names", async () => {
    vi.mocked(registryRequest).mockResolvedValue({
      data: [service, { ...service, id: "custom", title: "Custom conflict", connected: true }],
    });
    const toggle = vi.fn();
    render(
      <McpRegistryPicker
        attached={["tracker", "removed"]}
        reservedNames={["custom"]}
        onToggle={toggle}
        busy={false}
      />,
    );
    fireEvent.click(await screen.findByRole("switch", { name: "Work tracker" }));
    fireEvent.click(screen.getByRole("switch", { name: "removed" }));
    expect(toggle.mock.calls).toEqual([
      ["tracker", false],
      ["removed", false],
    ]);
    expect(screen.getByRole("switch", { name: "Custom conflict" })).toBeDisabled();
  });
});

// TRIUNE-FULL-AUDIT-bf7ac44fea886d
it.skip("asks for a Databricks workspace before connecting and selecting it", async () => {
  const databricks = { ...service, auth: "databricks", connect_provider: "databricks" };
  vi.mocked(registryRequest).mockResolvedValueOnce({ data: [databricks] });
  const toggle = vi.fn();
  render(<McpRegistryPicker attached={[]} onToggle={toggle} busy={false} />);
  fireEvent.click(await screen.findByRole("switch", { name: "Work tracker" }));
  expect(authorizeRegistryService).not.toHaveBeenCalled();
  expect(toggle).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Connect workspace" })).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Databricks workspace URL"), {
    target: { value: "https://workspace.example.test" },
  });
  vi.mocked(authorizeRegistryService).mockResolvedValue();
  vi.mocked(registryRequest).mockResolvedValue({ data: [{ ...databricks, connected: true }] });
  fireEvent.click(screen.getByRole("button", { name: "Connect workspace" }));
  await waitFor(() => expect(toggle).toHaveBeenCalledWith("tracker", true));
  expect(authorizeRegistryService).toHaveBeenCalledWith(
    databricks,
    expect.any(AbortSignal),
    "https://workspace.example.test",
  );
});

// TRIUNE-FULL-AUDIT-c20c33215cdcd5
it.skip("follows catalog cursors before showing the complete selection", async () => {
  vi.mocked(registryRequest)
    .mockResolvedValueOnce({ data: [service], next_cursor: "tracker" })
    .mockResolvedValueOnce({
      data: [{ ...service, id: "wiki", title: "Wiki", connected: true }],
      next_cursor: null,
    });
  const toggle = vi.fn();
  render(<McpRegistryPicker attached={[]} onToggle={toggle} busy={false} />);
  fireEvent.click(await screen.findByRole("switch", { name: "Wiki" }));
  expect(toggle).toHaveBeenCalledWith("wiki", true);
  expect(registryRequest).toHaveBeenNthCalledWith(2, "?after=tracker");
  expect(screen.getByRole("switch", { name: "Work tracker" })).toBeInTheDocument();
});
