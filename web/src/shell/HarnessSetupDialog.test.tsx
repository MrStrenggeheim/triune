import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import type { Host } from "@/hooks/useHosts";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import { authenticatedFetch } from "@/lib/identity";
import { HarnessSetupDialog } from "./HarnessSetupDialog";

vi.mock("@/lib/identity", () => ({ authenticatedFetch: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/components/blocks/TerminalView", () => ({
  TerminalView: () => <div data-testid="login-terminal" />,
}));

it.each(["managed", "manual", "failed", "probe-failed"])(
  "advances from %s to authentication and waits for explicit credential adoption",
  async (path) => {
    const host: Host = {
      host_id: "host/1",
      name: "Laptop",
      owner: "me",
      status: "online",
      configured_harnesses: { codex: path === "probe-failed" ? path : "binary-missing" },
      login_harnesses: ["codex"],
    };
    const catalog = {
      setup_steps: {
        codex: [
          {
            kind: "install",
            title: "Install Codex",
            detail: "",
            action: "install",
            command: "npm install -g @openai/codex",
            status_key: "installed",
          },
          {
            kind: "auth",
            title: "Connect Codex",
            detail: "Run the command in a terminal.",
            action: "auth",
            command: "codex login --device-auth",
            status_key: "authed",
            login_harness: "codex",
          },
        ],
      },
    };
    const writes: string[] = [];
    let finishSave!: (response: Response) => void;
    const onOpenChange = vi.fn();
    vi.mocked(authenticatedFetch).mockImplementation(async (url, init) => {
      if (init?.method === "POST") writes.push(String(url));
      if (url === "/v1/hosts") return Response.json({ hosts: [host] });
      if (url === "/v1/harnesses") return Response.json(catalog);
      if (url === "/v1/hosts/host%2F1/credentials/detected") {
        return Response.json({
          credentials: [{ family: "openai", source: "environment", env_var: "OPENAI_API_KEY" }],
        });
      }
      if (url === "/v1/hosts/host%2F1/harnesses/codex/install" && path === "failed") {
        return Response.json({ detail: "Installer unavailable" }, { status: 502 });
      }
      if (
        url === "/v1/hosts/host%2F1/harnesses/codex/install" ||
        url === "/v1/hosts/host%2F1/harnesses/refresh"
      ) {
        return Response.json({ configured_harnesses: { codex: "needs-auth" } });
      }
      if (url === "/v1/hosts/host%2F1/harnesses/codex/credential") {
        return new Promise<Response>((resolve) => {
          finishSave = resolve;
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CapabilitiesProvider
          info={{
            ...FALLBACK_SERVER_INFO,
            features: { harness_install: true },
            installable_harnesses: path === "manual" ? [] : ["codex"],
          }}
        >
          <HarnessSetupDialog
            open
            host={host}
            harness="codex"
            agentName="Codex"
            onOpenChange={onOpenChange}
          />
        </CapabilitiesProvider>
      </QueryClientProvider>,
      { reactStrictMode: true },
    );

    const user = userEvent.setup();
    const expected: string[] = [];
    if (path === "managed" || path === "failed") {
      const install = await screen.findByRole("button", { name: "Install" });
      expect(writes).toEqual([]);
      expect(screen.queryByLabelText("API key")).toBeNull();
      await user.click(install);
      expected.push("/v1/hosts/host%2F1/harnesses/codex/install");
    }
    if (path === "manual" || path === "failed") {
      expect(await screen.findByRole("button", { name: "Copy install command" })).toBeVisible();
      expect(screen.queryByRole("button", { name: /Sign in/ })).toBeNull();
      expect(writes).toEqual(expected);
      await user.click(screen.getByRole("button", { name: "Check again" }));
    }
    if (path !== "managed") expected.push("/v1/hosts/host%2F1/harnesses/refresh");
    const signIn = await screen.findByRole("button", { name: "Sign in to ChatGPT" });
    expect(signIn).toBeEnabled();
    expect(screen.queryByText(/Run the command in a terminal/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy login command" })).toBeNull();
    if (path === "managed") {
      await user.click(signIn);
      await screen.findByTestId("login-terminal");
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onOpenChange).not.toHaveBeenCalled();
    }
    const adopt = await screen.findByRole("button", { name: "Use it" });
    expect(screen.getByLabelText("API key")).toBeVisible();
    expect(adopt).toBeEnabled();
    expect(screen.queryByTestId("login-terminal")).toBeNull();
    expect(writes).toEqual(expected);
    await user.click(adopt);
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Sign in to ChatGPT" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Check again" })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(writes).toEqual([...expected, "/v1/hosts/host%2F1/harnesses/codex/credential"]);
    if (path === "failed") {
      finishSave(Response.json({ detail: "Not saved" }, { status: 500 }));
      await waitFor(() => expect(adopt).toBeEnabled());
      expect(screen.getByRole("button", { name: "Sign in to ChatGPT" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
      await user.keyboard("{Escape}");
      expect(onOpenChange).toHaveBeenCalledWith(false);
      return;
    }
    finishSave(Response.json({ configured_harnesses: { codex: true } }));
    const done = await screen.findByRole("button", { name: "Done" });
    expect(done).toBeEnabled();
    await user.click(done);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  },
);
