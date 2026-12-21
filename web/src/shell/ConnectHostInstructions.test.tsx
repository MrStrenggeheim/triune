// Modified for Triune.
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { setOmnigentHostConfig } from "@/lib/host";
import { ConnectHostDialog, ConnectHostInstructions } from "./ConnectHostInstructions";

afterEach(() => {
  cleanup();
  setOmnigentHostConfig({});
  delete window.__OMNIGENT_BASE_PATH__;
});

it("copies the host command with a quoted server URL", async () => {
  const user = userEvent.setup();
  const serverUrl = "https://omni.example.test/api?profile=dev&name=it's";
  const quotedUrl = "'https://omni.example.test/api?profile=dev&name=it'\"'\"'s'";
  render(<ConnectHostInstructions serverUrl={serverUrl} label="Connect your machine" />);
  expect(screen.getByText("Connect your machine")).toBeVisible();
  const command = `triune host --server ${quotedUrl}`;
  expect(screen.getByTestId("connect-host-command")).toHaveTextContent(command);
  await user.click(screen.getByTestId("connect-host-copy"));
  expect(await navigator.clipboard.readText()).toBe(command);
  expect(screen.queryByRole("tab")).toBeNull();
});

// TRIUNE-FULL-AUDIT-0421ffaf51894a
it.skip("uses the deployment's base path and embedded CLI suffix in the shared dialog", () => {
  window.__OMNIGENT_BASE_PATH__ = "/proxy/6767";
  setOmnigentHostConfig({ cliServerUrlSuffix: "/api?profile=dev&glob=*" });
  render(
    <ConnectHostDialog open onOpenChange={() => {}}>
      <button type="button">Add host…</button>
    </ConnectHostDialog>,
  );
  expect(screen.getByRole("dialog", { name: "Connect a host" })).toBeVisible();
  expect(screen.getByTestId("connect-host-command")).toHaveTextContent(
    `triune host --server '${window.location.origin}/proxy/6767/api?profile=dev&glob=*'`,
  );
});
