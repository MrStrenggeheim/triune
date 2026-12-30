// Modified for Triune.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { BridgeSetupApp } from "./server-selector-v2";

afterEach(() => {
  cleanup();
  delete (window as { triuneSetup?: unknown }).triuneSetup;
});

/** Install a minimal `triuneSetup` bridge; `over` replaces its defaults. */
function stubBridge(over: Record<string, unknown>) {
  (window as { triuneSetup?: unknown }).triuneSetup = {
    getServerUrl: async () => null,
    getRecentServers: async () => ["https://team.example.com/"],
    getManagedServers: async () => [],
    getCliStatus: async () => ({ installed: true }),
    copyText: async () => {},
    startLocalServer: async () => ({ ok: false }),
    ...over,
  };
}

// TRIUNE-FULL-AUDIT-45ac2f5bf3d585
it.skip("reserves a full-width 48px desktop title-bar band", async () => {
  stubBridge({});
  const { container } = render(<BridgeSetupApp />);
  await screen.findByRole("button", { name: /open triune/i });
  expect(container.firstElementChild).toHaveStyle({
    position: "fixed",
    top: "0px",
    left: "0px",
    right: "0px",
    height: "48px",
  });
});

// TRIUNE-FULL-AUDIT-85a1c7d2f092f7
it.skip("marks the desktop title-bar band as a window drag region", () => {
  stubBridge({});
  expect(renderToStaticMarkup(<BridgeSetupApp />)).toMatch(
    /^<div style="[^"]*-webkit-app-region:drag[;"]/,
  );
});

it("tags a connect with a request ID, shows only its phases, and cancels it", async () => {
  let progress: (p: { requestId?: string; phase?: string }) => void = () => {};
  let finish: (r: { cancelled?: boolean }) => void = () => {};
  const setServerUrl = vi.fn(
    (_url: string, _opts?: { requestId?: string }) =>
      new Promise<{ cancelled?: boolean }>((resolve) => {
        finish = resolve;
      }),
  );
  const target = "https://desk.test/projects/a/";
  const cancelServerConnection = vi.fn().mockResolvedValue(true);
  stubBridge({
    getRecentServers: async () => [target],
    setServerUrl,
    cancelServerConnection,
    onConnectionProgress: (cb: typeof progress) => {
      progress = cb;
      return () => {};
    },
  });
  render(<BridgeSetupApp />);
  const openButton = await screen.findByRole("button", { name: /open triune/i });
  await waitFor(() => expect(openButton).toBeEnabled());
  fireEvent.click(openButton);
  await waitFor(() => expect(setServerUrl).toHaveBeenCalledTimes(1));
  const requestId = setServerUrl.mock.calls[0][1]?.requestId;
  expect(requestId).toEqual(expect.any(String));

  act(() => progress({ requestId: "someone-else", phase: "authenticating" }));
  expect(screen.queryByText(/finish signing in/i)).not.toBeInTheDocument();
  act(() => progress({ requestId, phase: "authenticating" }));
  expect(screen.getByText(/finish signing in/i)).toBeInTheDocument();

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
  expect(cancelServerConnection).toHaveBeenCalledWith(requestId);
  // The shell's late result after a confirmed cancel reads as cancelled: idle, no error.
  await act(async () => finish({}));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  fireEvent.click(openButton);
  expect(setServerUrl.mock.calls.map(([url]) => url)).toEqual([target, target]);
  await act(async () => finish({}));
});

it("recovers a saved mounted default absent from recents without probing or starting a local CLI", async () => {
  const target = "http://127.0.0.1:6767/team/";
  const checkServer = vi.fn();
  const startLocalServer = vi.fn();
  const setServerUrl = vi.fn().mockResolvedValue({});
  stubBridge({
    getServerUrl: async () => target,
    getRecentServers: async () => [],
    checkServer,
    startLocalServer,
    setServerUrl,
  });
  render(<BridgeSetupApp />);
  const open = await screen.findByRole("button", { name: "Open Triune" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  await waitFor(() => expect(setServerUrl).toHaveBeenCalledWith(target, expect.any(Object)));
  expect(checkServer).not.toHaveBeenCalled();
  expect(startLocalServer).not.toHaveBeenCalled();
});

it("a cancel from the shell fails the terminal with Retry", async () => {
  const connectRunner = vi.fn().mockResolvedValue({ ok: true });
  stubBridge({
    getManagedServers: async () => ["https://team.example.com/"],
    getRecentServers: async () => [],
    connectRunner,
    setServerUrl: async () => ({ cancelled: true }),
  });
  render(<BridgeSetupApp />);
  fireEvent.click(await screen.findByRole("button", { name: /join your team/i }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /my laptop/i }));
  fireEvent.click(await screen.findByRole("button", { name: /open triune/i }));
  expect(await screen.findByText("Connection cancelled.")).toBeInTheDocument();
  expect(connectRunner).toHaveBeenCalledExactlyOnceWith("https://team.example.com/", "local");
  expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  expect(screen.queryByText(/server ready/i)).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-579fcd9c1ed63a
it.skip("shows manual instructions without an installer and detects the CLI after installation", async () => {
  const getCliStatus = vi
    .fn()
    .mockResolvedValueOnce({ installed: false, installSupported: false })
    .mockResolvedValueOnce({ installed: false, installSupported: false })
    .mockResolvedValueOnce({ installed: true, installSupported: false });
  const startLocalServer = vi.fn().mockResolvedValue({ ok: true, url: "http://localhost:6767/" });
  const installCli = vi.fn();
  const setServerUrl = vi.fn().mockResolvedValue({});
  stubBridge({
    getRecentServers: async () => [],
    getCliStatus,
    startLocalServer,
    installCli,
    setServerUrl,
  });
  render(<BridgeSetupApp />);
  fireEvent.click(await screen.findByRole("button", { name: /get started locally/i }));
  fireEvent.click(screen.getByRole("button", { name: "Install Triune" }));
  expect(screen.getByRole("link", { name: "Installation instructions" })).toHaveAttribute(
    "href",
    "https://github.com/MrStrenggeheim/triune#run-on-your-machine",
  );
  expect(screen.queryByRole("button", { name: "Continue anyway" })).not.toBeInTheDocument();
  expect(installCli).not.toHaveBeenCalled();
  expect(startLocalServer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByRole("alert");
  expect(startLocalServer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await waitFor(() => expect(setServerUrl).toHaveBeenCalledWith("http://localhost:6767/"));
  expect(installCli).not.toHaveBeenCalled();
  expect(startLocalServer).toHaveBeenCalledOnce();
});

// TRIUNE-FULL-AUDIT-297c0934b8972e
it.skip("keeps remote connections available without a CLI or installer", async () => {
  const setServerUrl = vi.fn().mockResolvedValue({});
  const startLocalServer = vi.fn();
  const installCli = vi.fn();
  stubBridge({
    getCliStatus: async () => ({ installed: false, installSupported: false }),
    setServerUrl,
    startLocalServer,
    installCli,
  });
  render(<BridgeSetupApp />);
  fireEvent.click(await screen.findByRole("button", { name: "Open Triune" }));
  await waitFor(() => expect(setServerUrl).toHaveBeenCalledOnce());
  expect(startLocalServer).not.toHaveBeenCalled();
  expect(installCli).not.toHaveBeenCalled();
});
