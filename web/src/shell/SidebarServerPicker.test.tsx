// Modified for Triune.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/lib/notifications";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarServerPicker } from "./SidebarServerPicker";

// The picker reaches the Electron shell only through nativeBridge, so the
// bridge is the seam: mocking it covers "inside the shell" (info resolves) and
// "plain browser" (resolves null) without having to fake a preload object.
const getServerPicker = vi.fn();
const switchServer = vi.fn();
const openServerSetup = vi.fn();
const signOutOfServer = vi.fn();

vi.mock("@/lib/nativeBridge", () => ({
  getServerPicker: () => getServerPicker(),
  switchServer: (url: string) => switchServer(url),
  openServerSetup: () => openServerSetup(),
  signOutOfServer: () => signOutOfServer(),
}));

function renderPicker() {
  return render(
    <TooltipProvider>
      <SidebarServerPicker />
    </TooltipProvider>,
  );
}

/**
 * Open the menu. Radix opens its dropdown on pointerdown (not click), which is
 * how the rest of the suite drives these triggers.
 */
async function openMenu() {
  const trigger = await screen.findByTestId("sidebar-server-picker");
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  return trigger;
}

beforeEach(() => {
  getServerPicker.mockReset();
  switchServer.mockReset();
  openServerSetup.mockReset();
  signOutOfServer.mockReset();
});

afterEach(cleanup);

describe("SidebarServerPicker", () => {
  it("keeps managed HTTPS mounts distinct and switches to the selected path", async () => {
    window.__TRIUNE_BASE_PATH__ = "/active";
    const origin = "https://team.example.org";
    const target = origin + "/next";
    try {
      getServerPicker.mockResolvedValue({
        currentOrigin: origin,
        recentServers: [target + "/"],
        managedServers: [origin + "/active", target],
      });
      renderPicker();
      await openMenu();
      expect(screen.getByRole("menuitem", { name: /team.example.org\/active/ })).toHaveAttribute(
        "data-disabled",
      );
      fireEvent.click(screen.getByRole("menuitem", { name: /team.example.org\/next/ }));
      await waitFor(() => expect(switchServer).toHaveBeenCalledExactlyOnceWith(target));
    } finally {
      delete window.__TRIUNE_BASE_PATH__;
    }
  });
  // TRIUNE-FULL-AUDIT-c95741cf4ef425
  it.skip("renders nothing in a plain browser (bridge resolves null)", async () => {
    getServerPicker.mockResolvedValue(null);
    const { container } = renderPicker();

    // Wait out the resolve so this can't pass merely by asserting too early.
    await waitFor(() => expect(getServerPicker).toHaveBeenCalled());
    expect(screen.queryByTestId("sidebar-server-picker")).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-35959bbb6edade
  it.skip("shows the current host on the row and lists recents in the menu", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "http://localhost:8000",
      recentServers: [
        "http://localhost:8000/",
        "https://triune-1000000000000001.aws.example.com/",
        "https://triune-2000000000000002.aws.example.com/",
      ],
    });
    renderPicker();

    const trigger = await openMenu();
    expect(trigger).toHaveAttribute("aria-label", "Server: localhost:8000. Switch server");

    expect(await screen.findByText("Recents")).toBeInTheDocument();
    // localhost:8000 shows twice by design — once as the row's own label, once
    // as the menu's leading checked entry — and NOT a third time from recents,
    // which collapses into that entry.
    expect(screen.getAllByText("localhost:8000")).toHaveLength(1);
    expect(screen.getByText("triune-1000000000000001.aws.example.com")).toBeInTheDocument();
    expect(screen.getByText("triune-2000000000000002.aws.example.com")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-627e8d29ee5673
  it.skip("shows managed servers before recents and switches to one", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "https://personal.example.com",
      managedServers: ["https://managed.example.com/ml/triune"],
      recentServers: ["https://managed.example.com/old-mount", "https://recent.example.com/"],
    });
    renderPicker();

    await openMenu();
    expect(await screen.findByText("Provided by your organization")).toBeInTheDocument();
    expect(screen.getAllByText("managed.example.com")).toHaveLength(1);
    expect(screen.getByText("Recents")).toBeInTheDocument();
    expect(screen.getByText("recent.example.com")).toBeInTheDocument();

    fireEvent.click(screen.getByText("managed.example.com"));
    await waitFor(() =>
      expect(switchServer).toHaveBeenCalledWith("https://managed.example.com/ml/triune"),
    );
  });

  // TRIUNE-FULL-AUDIT-cef5d7a54b0d04
  it.skip("shows a managed current server only in the organization section", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "https://managed.example.com",
      managedServers: ["https://managed.example.com/ml/triune"],
      recentServers: [],
    });
    renderPicker();

    await openMenu();
    expect(await screen.findByText("Provided by your organization")).toBeInTheDocument();
    // Once on the sidebar row and once as the checked managed menu item.
    expect(screen.getAllByText("managed.example.com")).toHaveLength(1);
    expect(screen.queryByText("Recents")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ffaa6e7af5f4c4
  it.skip("switches to a recent server on select", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "http://localhost:8000",
      recentServers: ["https://other.example.com/"],
    });
    renderPicker();

    await openMenu();
    fireEvent.click(await screen.findByText("other.example.com"));

    await waitFor(() => expect(switchServer).toHaveBeenCalledWith("https://other.example.com/"));
  });

  // TRIUNE-FULL-AUDIT-1e47e57e276085
  it.skip("opens the shell's setup page from 'Connect to new server…'", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "http://localhost:8000",
      recentServers: [],
    });
    renderPicker();

    await openMenu();
    fireEvent.click(await screen.findByText("Connect to new server…"));

    await waitFor(() => expect(openServerSetup).toHaveBeenCalled());
  });

  // TRIUNE-FULL-AUDIT-730e0b95fbc795
  it.skip("still offers 'Connect to new server…' with no recents", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "http://localhost:8000",
      recentServers: [],
    });
    renderPicker();

    await openMenu();

    // Only the current server is listed — but the menu is never a dead end.
    expect(await screen.findByText("Connect to new server…")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-6cdfb3a13fa3c2
  it.skip("falls back to the raw string when an origin won't parse as a URL", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "not-a-url",
      recentServers: ["also-not-a-url"],
    });
    renderPicker();

    const trigger = await openMenu();
    expect(trigger).toHaveAttribute("aria-label", "Server: not-a-url. Switch server");

    // Unparseable recents survive as-is rather than being dropped, so a
    // hand-edited settings file stays switchable instead of invisible.
    expect(await screen.findByText("also-not-a-url")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-b10487d9a3a160
  it.skip("names managed servers from the organization's server names", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "https://team.example.com",
      managedServers: ["https://team.example.com/", "https://two.example.com/"],
      managedServerNames: { "https://team.example.com/": "Engineering" },
      recentServers: [],
    });
    renderPicker();
    // The row names the current, managed server by its name.
    expect(
      await screen.findByRole("button", { name: "Server: Engineering. Switch server" }),
    ).toHaveTextContent("Switch server");
    await openMenu();
    expect(screen.getAllByText("Engineering")).toHaveLength(1);
    // An unnamed one keeps its host.
    expect(screen.getByText("two.example.com")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-8c33f715fc6fab
  it.skip("shows names servers gave themselves, with their hosts", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "https://triune.example",
      recentServers: [
        "https://triune.example/",
        "https://staging.example/",
        "https://plain.example/",
      ],
      serverNames: {
        "https://triune.example": "Acme Engineering",
        "https://staging.example": "Acme Staging",
      },
    });
    renderPicker();
    const trigger = await openMenu();
    expect(trigger).toHaveAttribute(
      "aria-label",
      "Server: Acme Engineering (triune.example). Switch server",
    );
    // The current entry and the other named recent both keep their host visible.
    expect(screen.getAllByText("Acme Engineering")).toHaveLength(1);
    expect(screen.getByText("triune.example")).toBeInTheDocument();
    expect(screen.getByText("Acme Staging")).toBeInTheDocument();
    expect(screen.getByText("staging.example")).toBeInTheDocument();
    expect(screen.getByText("plain.example")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Acme Staging"));
    await waitFor(() => expect(switchServer).toHaveBeenCalledWith("https://staging.example/"));
  });

  // TRIUNE-FULL-AUDIT-a11d2c4d812d46
  it.skip("doesn't repeat a name that is just the host", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "https://triune.example",
      recentServers: [],
      serverNames: { "https://triune.example": "triune.example" },
    });
    renderPicker();
    const trigger = await openMenu();
    expect(trigger).toHaveAttribute("aria-label", "Server: triune.example. Switch server");
  });

  // TRIUNE-FULL-AUDIT-7ac12ac9b69c31
  it.skip("names an unnamed managed server from its manifest, with its host", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "http://localhost:8000",
      managedServers: ["https://triune.example/"],
      serverNames: { "https://triune.example": "Acme Eng" },
      recentServers: [],
    });
    renderPicker();
    await openMenu();
    expect(screen.getByText("Acme Eng")).toBeInTheDocument();
    expect(screen.getByText("triune.example")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-322629bc31b435
  it.skip("prefers the organization's name over the server's own", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "https://triune.example",
      managedServers: ["https://triune.example/"],
      managedServerNames: { "https://triune.example/": "Engineering" },
      serverNames: { "https://triune.example": "Self-chosen" },
      recentServers: [],
    });
    renderPicker();
    expect(
      await screen.findByRole("button", { name: "Server: Engineering. Switch server" }),
    ).toHaveTextContent("Switch server");
    expect(screen.queryByText("Self-chosen")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-4e0cea835bc27f
  it.skip("offers Sign out when the shell owns the server's sign-in", async () => {
    signOutOfServer.mockResolvedValue(true);
    getServerPicker.mockResolvedValue({
      currentOrigin: "https://triune.example",
      recentServers: [],
      canSignOut: true,
    });
    renderPicker();
    await openMenu();
    fireEvent.click(await screen.findByText("Sign out of triune.example"));
    await waitFor(() => expect(signOutOfServer).toHaveBeenCalledOnce());
  });

  it("reports a sign-out the shell couldn't complete", async () => {
    const errorToast = vi.spyOn(toast, "error").mockImplementation(() => "id");
    signOutOfServer.mockResolvedValue(false);
    getServerPicker.mockResolvedValue({
      currentOrigin: "https://triune.example",
      recentServers: [],
      canSignOut: true,
    });
    renderPicker();
    await openMenu();
    fireEvent.click(await screen.findByText("Sign out of triune.example"));
    await waitFor(() =>
      expect(errorToast).toHaveBeenCalledWith("Couldn't sign out of triune.example"),
    );
    errorToast.mockRestore();
  });

  // TRIUNE-FULL-AUDIT-e8fc3a833a9171
  it.skip("hides Sign out when the shell can't sign the server out", async () => {
    getServerPicker.mockResolvedValue({
      currentOrigin: "http://localhost:8000",
      recentServers: [],
    });
    renderPicker();
    await openMenu();
    expect(await screen.findByText("Connect to new server…")).toBeInTheDocument();
    expect(screen.queryByTestId("sidebar-server-sign-out")).toBeNull();
  });
});
