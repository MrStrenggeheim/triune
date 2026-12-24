// Modified for Triune.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { showToast } from "@/components/ui/toast";
import { copyText } from "@/lib/clipboard";
import { authenticatedFetch } from "@/lib/identity";
import { HarnessSetupDialog, ManualHarnessHint } from "@/shell/HarnessSetupDialog";
import { HarnessFixDialog, type HarnessFixDialogProps } from "./HarnessFixDialog";

const viewer = vi.hoisted(() => vi.fn<() => string | null>());
vi.mock("@/lib/identity", () => ({ authenticatedFetch: vi.fn(), getCurrentUserId: viewer }));
vi.mock("@/hooks/useViewerId", () => ({ useViewerId: viewer }));
vi.mock("@/components/ui/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/components/blocks/TerminalView", () => ({
  TerminalView: ({
    signIn,
    onStateChange,
  }: {
    signIn: { hostId: string; harness: string };
    onStateChange: (state: { kind: "closed"; code: number; reason: string }) => void;
  }) => (
    <>
      <button
        type="button"
        onClick={() =>
          onStateChange({ kind: "closed", code: 4404, reason: "terminal session ended" })
        }
      >
        Finish {signIn.harness} sign-in on {signIn.hostId}
      </button>
      <button
        type="button"
        onClick={() => onStateChange({ kind: "closed", code: 1006, reason: "" })}
      >
        Disconnect
      </button>
    </>
  ),
}));
vi.mock("@/lib/CapabilitiesContext", () => ({
  useServerInfo: () => ({
    features: { harness_install: true },
    installable_harnesses: [
      "claude-native",
      "codex-native",
      "opencode-native",
      "pi-native",
      "qwen-native",
      "deepseek-harness",
      "cursor-native",
      "kiro-native",
      "antigravity-native",
      "goose-native",
      "grok",
      "jcode",
    ],
  }),
}));

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

const catalog = {
  data: [],
  setup_steps: {
    "codex-native": [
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
        title: "Sign in",
        detail: "",
        action: "command",
        command: "codex login",
        login_harness: "codex",
        status_key: "authed",
      },
    ],
    "claude-native": [
      {
        kind: "auth",
        title: "Sign in",
        detail: "",
        action: "command",
        command: "claude auth login --claudeai",
        login_harness: "claude",
        status_key: "authed",
      },
    ],
    "cursor-native": [
      {
        kind: "install",
        action: "install",
        command: "cursor-install",
        update_command: "cursor-update",
        status_key: "installed",
      },
      {
        kind: "auth",
        action: "command",
        command: "cursor-agent login",
        login_harness: "cursor",
        status_key: "authed",
      },
    ],
    "opencode-native": [
      {
        kind: "auth",
        action: "command",
        command: "opencode auth login",
        login_harness: "opencode",
        status_key: "authed",
      },
    ],
    "qwen-native": [
      {
        kind: "auth",
        action: "command",
        command: "qwen",
        detail: "Enter /auth to select a provider.",
        status_key: null,
      },
    ],
    "pi-native": [
      {
        kind: "auth",
        title: "Sign in",
        detail: "",
        action: "command",
        command: null,
        status_key: "authed",
      },
    ],
  },
};

const baseProps: HarnessFixDialogProps = {
  open: true,
  onOpenChange: vi.fn(),
  mode: "reconfigure",
  host: {
    host_id: "host/1",
    name: "Local laptop",
    owner: "me",
    status: "online",
    harness_update: true,
  },
  harness: "codex-native",
  harnessLabel: "Codex",
  onFixed: vi.fn(),
};

function renderDialog(overrides: Partial<HarnessFixDialogProps> = {}) {
  const props = { ...baseProps, ...overrides };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <HarnessFixDialog {...props} />
    </QueryClientProvider>,
    { reactStrictMode: true },
  );
  return props;
}

beforeEach(() => {
  vi.clearAllMocks();
  viewer.mockReturnValue("me");
  vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
    if (String(input) === "/v1/harnesses") return json(catalog);
    if (String(input).endsWith("/credentials/detected")) return json({ credentials: [] });
    throw new Error(`Unexpected URL: ${String(input)}`);
  });
});

describe("HarnessFixDialog", () => {
  it("does not accept provider readiness as proof of Claude sign-in", async () => {
    const host = {
      ...baseProps.host,
      harness_accounts: true,
      configured_harnesses: { "claude-native": "auth-probe-failed" },
    };
    const replies = [json({ signed_in: false }), json({}), json({ signed_in: true })];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      if (input === "/v1/harnesses") return json(catalog);
      if (String(input).endsWith("/credentials/detected")) return json({ credentials: [] });
      if (String(input).endsWith("/harnesses/refresh"))
        return json({ configured_harnesses: { "claude-native": true } });
      if (input === "/v1/hosts/host%2F1/harnesses/claude-native/accounts/default/check")
        return replies.shift()!;
      throw new Error(`Unexpected URL: ${input}`);
    });
    const props = renderDialog({
      host,
      mode: "setup",
      harness: "claude-native",
      harnessLabel: "Claude",
    });
    const user = userEvent.setup();
    const check = await screen.findByRole("button", { name: "Check again" });
    await user.click(check);
    expect(await screen.findByText(/Still not signed in/)).toBeVisible();
    await user.click(check);
    expect(await screen.findByText(/did not confirm Claude sign-in/)).toBeVisible();
    expect(props.onFixed).not.toHaveBeenCalled();
    await user.click(check);
    await waitFor(() => expect(props.onFixed).toHaveBeenCalledTimes(1));
  });

  describe.each(["Settings", "New Chat"])("%s managed installers", (surface) => {
    it.each([
      ["cursor-native", "cursor", true],
      ["antigravity-native", "antigravity", true],
      ["kiro-native", "kiro", false],
      ["goose-native", "goose", false],
      ["grok", "grok", false],
      ["jcode", "jcode", false],
    ] as const)("verifies %s before offering one private login", async (harness, slug, tracked) => {
      const host = {
        ...baseProps.host,
        configured_harnesses: { [harness]: "binary-missing" },
        managed_harnesses: [harness],
        login_harnesses: [slug],
      };
      const installUrl = `/v1/hosts/host%2F1/harnesses/${harness}/install`;
      let finishInstall!: (response: Response) => void;
      const installation = new Promise<Response>((resolve) => {
        finishInstall = resolve;
      });
      const posts: string[] = [];
      vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
        const url = String(input);
        if (init?.method === "POST") posts.push(url);
        if (url === "/v1/hosts") return json({ hosts: [host] });
        if (url === "/v1/harnesses")
          return json({
            setup_steps: {
              [harness]: [
                {
                  ...catalog.setup_steps["cursor-native"][0],
                  title: "Install CLI",
                  detail: "",
                  command: "manual-install",
                },
                {
                  ...catalog.setup_steps["cursor-native"][1],
                  title: "Connect provider",
                  detail: "Choose your provider.",
                  login_harness: slug,
                  command: "manual-login",
                  status_key: tracked ? "authed" : null,
                },
              ],
            },
          });
        if (url === installUrl) return installation;
        if (url.endsWith("/harnesses/refresh"))
          return json({ configured_harnesses: { [harness]: true } });
        throw new Error(`Unexpected URL: ${url}`);
      });
      const onOpenChange = vi.fn();
      if (surface === "Settings") {
        renderDialog({ mode: "setup", host, harness, harnessLabel: slug, onOpenChange });
      } else {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
          <QueryClientProvider client={client}>
            <HarnessSetupDialog
              open
              host={host}
              harness={harness}
              agentName={slug}
              onOpenChange={onOpenChange}
            />
          </QueryClientProvider>,
          { reactStrictMode: true },
        );
      }
      const user = userEvent.setup();
      const confirm = await screen.findByRole("button", { name: "Install" });
      const dialog = screen.getByRole("dialog");
      expect(posts).toEqual([]);
      expect(screen.queryByText("manual-install")).toBeNull();
      expect(screen.queryByRole("button", { name: /Sign in/ })).toBeNull();
      await user.click(confirm);
      await waitFor(() => expect(posts).toEqual([installUrl]));
      expect(dialog).toHaveTextContent(/Installing .*on Local laptop/);
      finishInstall(
        json({
          configured_harnesses: { [harness]: tracked ? "needs-auth" : true },
          version: "2.0",
        }),
      );
      const signIn = await screen.findByRole("button", { name: /^Sign in/ });
      expect(screen.getByRole("dialog")).toBe(dialog);
      expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Finish .* sign-in/ })).toBeNull();
      expect(screen.queryByText("manual-login")).toBeNull();
      expect(onOpenChange).not.toHaveBeenCalled();
      if (!tracked) expect(dialog).toHaveTextContent(/can’t verify provider sign-in/);
      await user.click(signIn);
      const finishName = `Finish ${slug} sign-in on host/1`;
      await screen.findByRole("button", { name: finishName });
      expect(screen.getByRole("dialog")).toBe(dialog);
      if (harness === "cursor-native") {
        await user.click(screen.getByRole("button", { name: "Disconnect" }));
        expect(await screen.findByText("manual-login")).toBeVisible();
        expect(posts).toEqual([installUrl]);
        expect(onOpenChange).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: /^Sign in/ }));
      }
      await user.click(await screen.findByRole("button", { name: finishName }));
      await waitFor(() =>
        expect(posts).toEqual([installUrl, "/v1/hosts/host%2F1/harnesses/refresh"]),
      );
      if (surface === "Settings") {
        await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      } else {
        expect(await screen.findByRole("button", { name: "Done" })).toBeEnabled();
      }
    });
  });

  it("offers installation after a successful Node prerequisite check, before asking for a key", async () => {
    const calls: string[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      calls.push(url);
      if (url.endsWith("/refresh"))
        return json({ configured_harnesses: { "deepseek-harness": "binary-missing" } });
      if (url.endsWith("/install"))
        return json({ configured_harnesses: { "deepseek-harness": "needs-auth" } });
      throw new Error(`Unexpected URL: ${url}`);
    });
    renderDialog({
      mode: "setup",
      harness: "deepseek-harness",
      harnessLabel: "DeepSeek",
      host: { ...baseProps.host, configured_harnesses: { "deepseek-harness": "version-too-low" } },
    });
    expect(screen.getByText(/Install Node.js/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    const install = await screen.findByRole("button", { name: "Install" });
    expect(calls).toEqual(["/v1/hosts/host%2F1/harnesses/refresh"]);
    expect(screen.queryByLabelText("API key")).toBeNull();
    await userEvent.click(install);
    expect(await screen.findByLabelText("API key")).toBeVisible();
    expect(calls.at(-1)).toBe("/v1/hosts/host%2F1/harnesses/deepseek-harness/install");
  });

  it.each(["probe-failed", undefined])(
    "verifies %s after installation before offering login",
    async (status) => {
      let checks = 0;
      vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/v1/harnesses") return json(catalog);
        if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
        if (url.endsWith("/install"))
          return json({
            configured_harnesses: status ? { "codex-native": status } : {},
            version: "2.1",
          });
        if (url.endsWith("/refresh")) {
          checks++;
          return json({
            configured_harnesses: { "codex-native": checks === 1 ? "probe-failed" : "needs-auth" },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      const props = renderDialog({
        mode: "setup",
        host: { ...baseProps.host, configured_harnesses: { "codex-native": "binary-missing" } },
      });
      await userEvent.click(screen.getByRole("button", { name: "Install" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/Couldn’t verify/);
      expect(checks).toBe(1);
      expect(screen.queryByLabelText("API key")).toBeNull();
      expect(props.onFixed).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(await screen.findByLabelText("API key")).toBeVisible();
    },
  );

  it("blocks standalone dismissal during a credential save and restores controls after failure", async () => {
    let finish!: (response: Response) => void;
    const request = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/credential")) return request;
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("API key"), "example");
    await user.click(screen.getByTestId("harness-credential-save"));
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Check again" })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(props.onOpenChange).not.toHaveBeenCalled();
    finish(json({ detail: "Not saved" }, { status: 500 }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled());
    await user.keyboard("{Escape}");
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each([
    ["probe-failed", "version-too-low", "Update"],
    ["readiness-error", "binary-missing", "Install"],
    [undefined, "needs-auth", "Sign in to ChatGPT"],
  ] as const)(
    "rechecks %s once and offers the next confirmed step",
    async (initial, refreshed, action) => {
      const calls: string[] = [];
      vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/v1/harnesses") return json(catalog);
        if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
        calls.push(url);
        if (url.endsWith("/harnesses/refresh")) {
          return json({ configured_harnesses: { "codex-native": refreshed } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      const props = renderDialog({
        mode: "setup",
        host: {
          ...baseProps.host,
          login_harnesses: ["codex"],
          configured_harnesses: initial ? { "codex-native": initial } : null,
        },
      });
      expect(await screen.findByRole("button", { name: action })).toBeEnabled();
      expect(calls).toEqual(["/v1/hosts/host%2F1/harnesses/refresh"]);
      expect(props.onFixed).not.toHaveBeenCalled();
    },
  );

  it("waits for confirmation before updating an outdated harness, then advances to sign-in", async () => {
    const updates = vi.fn();
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/install?update=true")) {
        updates();
        return json({ configured_harnesses: { "codex-native": "needs-auth" }, version: "2.0" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog({
      mode: "setup",
      host: {
        ...baseProps.host,
        login_harnesses: ["codex"],
        configured_harnesses: { "codex-native": "version-too-low" },
      },
    });
    const update = await screen.findByRole("button", { name: "Update" });
    expect(updates).not.toHaveBeenCalled();
    await userEvent.click(update);
    expect(await screen.findByRole("button", { name: "Sign in to ChatGPT" })).toBeVisible();
    expect(updates).toHaveBeenCalledOnce();
    expect(props.onFixed).not.toHaveBeenCalled();
  });

  it("uses the catalog's manual update and provider instructions in read-only hints", async () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <ManualHarnessHint
          harness="cursor-native"
          name="Cursor"
          hostName="Laptop"
          reason="version-too-low"
        />
        <ManualHarnessHint
          harness="qwen-native"
          name="Qwen"
          hostName="Laptop"
          reason="needs-auth"
        />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("cursor-update")).toBeVisible();
    expect(screen.getByText(/Enter \/auth/)).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    expect(authenticatedFetch).toHaveBeenCalledOnce();
  });

  it.each([false, undefined])(
    "uses the manual command when update support is %s",
    async (supported) => {
      renderDialog({ mode: "update", host: { ...baseProps.host, harness_update: supported } });
      await userEvent.click(await screen.findByRole("button", { name: "Copy update command" }));
      expect(copyText).toHaveBeenCalledWith("npm install -g @openai/codex");
      expect(
        vi.mocked(authenticatedFetch).mock.calls.some(([url]) => String(url).includes("/install")),
      ).toBe(false);
    },
  );

  it.each(["install", "verification"] as const)(
    "offers the Cursor command after a failed %s without launching login",
    async (failure) => {
      const calls: string[] = [];
      vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/v1/harnesses") return json(catalog);
        calls.push(url);
        if (failure === "install") return json({ detail: "Download failed" }, { status: 502 });
        return json({ configured_harnesses: { "cursor-native": "probe-failed" } });
      });
      const props = renderDialog({
        mode: "setup",
        harness: "cursor-native",
        harnessLabel: "Cursor",
        host: {
          ...baseProps.host,
          managed_harnesses: ["cursor-native"],
          login_harnesses: ["cursor"],
          configured_harnesses: { "cursor-native": "binary-missing" },
        },
      });
      await userEvent.click(screen.getByRole("button", { name: "Install" }));
      expect(await screen.findByText("cursor-install")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Sign in to Cursor" })).toBeNull();
      expect(props.onFixed).not.toHaveBeenCalled();
      expect(calls.filter((url) => url.endsWith("/install"))).toHaveLength(1);
      expect(calls.filter((url) => url.endsWith("/refresh"))).toHaveLength(
        failure === "verification" ? 1 : 0,
      );
    },
  );

  it("requires an explicit update for a managed CLI and skips login when the host confirms readiness", async () => {
    const updates = vi.fn();
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      if (input === "/v1/harnesses") return json(catalog);
      if (input === "/v1/hosts/host%2F1/harnesses/cursor-native/install?update=true") {
        updates();
        return json({ configured_harnesses: { "cursor-native": true }, version: "2.0" });
      }
      throw new Error(`Unexpected URL: ${input}`);
    });
    const props = renderDialog({
      mode: "update",
      harness: "cursor-native",
      harnessLabel: "Cursor",
      host: {
        ...baseProps.host,
        managed_harnesses: ["cursor-native"],
        login_harnesses: ["cursor"],
        configured_harnesses: { "cursor-native": true },
      },
    });
    const confirm = await screen.findByRole("button", { name: "Update" });
    expect(updates).not.toHaveBeenCalled();
    await userEvent.click(confirm);
    await waitFor(() => expect(props.onFixed).toHaveBeenCalledOnce());
    expect(updates).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Sign in to Cursor" })).toBeNull();
  });

  it("unlocks the host's login after a manual install and rechecks after exit", async () => {
    vi.mocked(authenticatedFetch)
      .mockResolvedValueOnce(json(catalog))
      .mockResolvedValueOnce(json({ configured_harnesses: { "cursor-native": "needs-auth" } }))
      .mockResolvedValueOnce(json({ configured_harnesses: { "cursor-native": true } }));
    const props = renderDialog({
      mode: "install",
      host: { ...baseProps.host, login_harnesses: ["cursor"] },
      harness: "cursor-native",
      harnessLabel: "Cursor",
    });
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Copy install command" });
    expect(screen.queryByRole("button", { name: "Sign in to Cursor" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await user.click(await screen.findByRole("button", { name: "Sign in to Cursor" }));
    await user.click(
      await screen.findByRole("button", { name: "Finish cursor sign-in on host/1" }),
    );
    await waitFor(() => expect(props.onFixed).toHaveBeenCalledOnce());
    expect(authenticatedFetch).toHaveBeenLastCalledWith("/v1/hosts/host%2F1/harnesses/refresh", {
      method: "POST",
    });
  });

  it("cancels the private sign-in without checking readiness and allows a new attempt", async () => {
    const props = renderDialog({ host: { ...baseProps.host, login_harnesses: ["codex"] } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Sign in to ChatGPT" }));
    const terminal = await screen.findByText(/Finish codex/);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(terminal).not.toBeInTheDocument();
    expect(props.onFixed).not.toHaveBeenCalled();
    expect(
      vi.mocked(authenticatedFetch).mock.calls.some(([, init]) => init?.method === "POST"),
    ).toBe(false);
    await user.click(screen.getByRole("button", { name: "Sign in to ChatGPT" }));
    expect(await screen.findByText(/Finish codex/)).not.toBe(terminal);
  });

  it("lets a user retry a disconnected Codex login without installing or claiming readiness", async () => {
    const props = renderDialog({ host: { ...baseProps.host, login_harnesses: ["codex"] } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Sign in to ChatGPT" }));
    expect(screen.getByText(/one-time code/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Show terminal" }));
    await user.click(await screen.findByRole("button", { name: "Disconnect" }));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByText("codex login --device-auth")).toBeVisible();
    expect(props.onFixed).not.toHaveBeenCalled();
    expect(
      vi.mocked(authenticatedFetch).mock.calls.every(([, init]) => init?.method !== "POST"),
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Sign in to ChatGPT" }));
    expect(screen.getByRole("button", { name: "Show terminal" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("keeps New Chat sign-in available after an inconclusive Claude check", async () => {
    const host = {
      ...baseProps.host,
      harness_accounts: true,
      login_harnesses: ["claude"],
      configured_harnesses: { "claude-native": "auth-probe-failed" },
    };
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      if (input === "/v1/hosts") return json({ hosts: [host] });
      if (input === "/v1/harnesses") return json(catalog);
      if (String(input).endsWith("/credentials/detected")) return json({ credentials: [] });
      if (String(input).endsWith("/default/check"))
        return json({ detail: "timeout" }, { status: 504 });
      throw new Error(`Unexpected URL: ${input}`);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <HarnessSetupDialog
          open
          host={host}
          harness="claude-native"
          agentName="Claude"
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Check sign-in" }));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith("Couldn’t verify sign-in on Local laptop."),
    );
    expect(await screen.findByRole("button", { name: "Sign in to Claude" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  });

  it("refreshes the New Chat checklist through the same sign-in terminal", async () => {
    const host = {
      ...baseProps.host,
      harness_accounts: true,
      login_harnesses: ["codex"],
      configured_harnesses: { "codex-native": "needs-auth" },
    };
    const saved: unknown[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      if (input === "/v1/harness-identities") {
        if (init?.method === "POST") saved.push(JSON.parse(String(init.body)));
        return json({ identities: [] });
      }
      if (input === "/v1/hosts") return json({ hosts: [host] });
      if (input === "/v1/harnesses") return json(catalog);
      if (input === "/v1/hosts/host%2F1/harnesses/refresh")
        return json({ configured_harnesses: { "codex-native": true } });
      throw new Error(`Unexpected URL: ${input}`);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <HarnessSetupDialog
          open
          host={host}
          harness="codex-native"
          agentName="Codex"
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Sign in to ChatGPT" }));
    const field = await screen.findByPlaceholderText("Codex Personal");
    expect(screen.queryByText(/Finish codex/)).toBeNull();
    await user.type(field, "  Research  {Enter}");
    expect(saved).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Show terminal" }));
    await user.click(await screen.findByRole("button", { name: "Finish codex sign-in on host/1" }));
    expect(await screen.findByRole("button", { name: "Done" })).toBeVisible();
    expect(saved).toEqual([
      { host_id: "host/1", harness: "codex-native", account_id: null, name: "Research" },
    ]);
    expect(screen.queryByRole("button", { name: "Sign in to ChatGPT" })).toBeNull();
  });

  it("retains the manual /auth step when the host only verifies the Qwen binary", async () => {
    vi.mocked(authenticatedFetch)
      .mockResolvedValueOnce(json(catalog))
      .mockResolvedValueOnce(json({ configured_harnesses: { "qwen-native": true } }));
    const props = renderDialog({ mode: "install", harness: "qwen-native", harnessLabel: "Qwen" });
    await userEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(await screen.findByText(/Enter \/auth/)).toBeVisible();
    expect(props.onFixed).not.toHaveBeenCalled();
  });
  it.each([
    ["install", "not installed"],
    ["update", "out of date"],
  ] as const)(
    "opens manual setup without an install request when Cursor is %s (%s)",
    async (mode, _state) => {
      renderDialog({ mode, harness: "cursor-native", harnessLabel: "Cursor" });

      const title =
        mode === "update" ? "Update Cursor on Local laptop" : "Set up Cursor on Local laptop";
      expect(screen.getByRole("heading", { name: title })).toBeVisible();
      await userEvent.click(await screen.findByRole("button", { name: `Copy ${mode} command` }));
      expect(copyText).toHaveBeenCalledWith(`cursor-${mode}`);
      expect(screen.queryByText("cursor-agent login")).toBeNull();
      expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
      expect(
        vi
          .mocked(authenticatedFetch)
          .mock.calls.some(([input]) => String(input).endsWith("/install")),
      ).toBe(false);
    },
  );

  it("shows the Isaac setup fallback without calling the credential endpoint", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      throw new Error(`Unexpected URL: ${url} ${init?.method}`);
    });
    renderDialog();
    const user = userEvent.setup();

    expect(screen.getByLabelText("API key")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /Use Isaac/ }));
    expect(screen.getByText("triune setup")).toBeVisible();
    expect(screen.getByText(/Databricks — workspace/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
    expect(
      vi
        .mocked(authenticatedFetch)
        .mock.calls.every(([input]) => !String(input).endsWith("/credential")),
    ).toBe(true);
  });

  it("finishes Isaac setup when Check again reports gateway readiness", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/harnesses/refresh")) {
        expect(init).toEqual({ method: "POST" });
        return json({
          configured_harnesses: { "codex-native": true },
          gateway_inference: { "codex-native": true },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /Use Isaac/ }));
    await user.click(screen.getByRole("button", { name: "Check again" }));

    await waitFor(() =>
      expect(props.onFixed).toHaveBeenCalledWith({
        configuredHarnesses: { "codex-native": true },
        credentialKind: "isaac",
        gatewayInference: { "codex-native": true },
      }),
    );
    expect(showToast).toHaveBeenCalledWith("Codex is ready on Local laptop");
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  // TRIUNE-FULL-AUDIT-f8455b2fe90262
  it.skip("keeps Isaac setup open when Check again is not ready", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/harnesses/refresh")) {
        return json({
          configured_harnesses: { "codex-native": "needs-auth" },
          gateway_inference: { "codex-native": false },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /Use Isaac/ }));
    await user.click(screen.getByRole("button", { name: "Check again" }));

    expect(await screen.findByText("Still not signed in on Local laptop.")).toBeVisible();
    expect(props.onFixed).not.toHaveBeenCalled();
    expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("shows Claude's server command without interactive login and succeeds after Check again", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/harnesses/refresh")) {
        expect(init).toEqual({ method: "POST" });
        return json({
          configured_harnesses: { "claude-native": true },
          gateway_inference: null,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog({
      harness: "claude-native",
      harnessLabel: "Claude Code",
      host: { ...baseProps.host, login_harnesses: [] },
    });
    const user = userEvent.setup();

    await screen.findByRole("button", { name: "Copy login command" });

    expect(
      screen.getByRole("heading", { name: "Sign in to Claude Code on Local laptop" }),
    ).toBeVisible();
    expect(screen.getByText("claude auth login --claudeai")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Copy login command" }));
    expect(copyText).toHaveBeenCalledWith("claude auth login --claudeai");

    expect(showToast).toHaveBeenCalledWith("Copied to clipboard.");
    await user.click(screen.getByRole("button", { name: "Check again" }));

    await waitFor(() =>
      expect(props.onFixed).toHaveBeenCalledWith({
        configuredHarnesses: { "claude-native": true },
        credentialKind: "personal",
        gatewayInference: null,
      }),
    );
  });

  it("waits for the viewer and stops a machine sign-in when the session changes", async () => {
    viewer.mockReturnValue(null);
    const fetch = vi.mocked(authenticatedFetch);
    fetch.mockImplementation(async (input) => {
      if (input === "/v1/harnesses") return json(catalog);
      if (input === "/v1/harness-identities") return json({ identities: [] });
      if (String(input).endsWith("/credentials/detected")) return json({ credentials: [] });
      throw new Error(`Unexpected URL: ${input}`);
    });
    const client = new QueryClient();
    const host = { ...baseProps.host, harness_accounts: true, login_harnesses: ["codex"] };
    const dialog = () => (
      <QueryClientProvider client={client}>
        <HarnessFixDialog {...baseProps} host={host} />
      </QueryClientProvider>
    );
    const view = render(dialog());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Sign in to ChatGPT" }));
    expect(await screen.findByText("Checking your account…")).toBeVisible();
    expect(screen.queryByText(/Finish codex/)).toBeNull();
    viewer.mockReturnValue("me");
    view.rerender(dialog());
    await user.type(await screen.findByPlaceholderText("Codex Personal"), "Private{Enter}");
    expect(await screen.findByText(/Finish codex/)).toBeVisible();
    viewer.mockReturnValue("another");
    view.rerender(dialog());
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByText(/Finish codex/)).toBeNull();
    expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it.each(["first", "linked", "interrupted", "unverified", "shared", "session changed"])(
    "handles %s Claude machine sign-in without changing other profiles",
    async (scenario) => {
      const harness = "claude-native";
      const host = {
        ...baseProps.host,
        harness_accounts: true,
        owner: scenario === "shared" ? "another" : "me",
      };
      const writes: unknown[] = [];
      const profiles = [
        { host_id: host.host_id, account_id: scenario === "linked" ? null : "a".repeat(32) },
        { host_id: "other", account_id: null },
      ];
      vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
        if (input === "/v1/harnesses") return json(catalog);
        if (String(input).endsWith("/credentials/detected")) return json({ credentials: [] });
        if (input === "/v1/harness-identities") {
          if (init?.method !== undefined) writes.push(JSON.parse(String(init.body)));
          return json({ identities: [{ id: "one", harness, name: "Claude Personal", profiles }] });
        }
        if (input === "/v1/hosts/host%2F1/harnesses/refresh") {
          if (scenario === "session changed") viewer.mockReturnValue("another");
          return json({
            configured_harnesses: { [harness]: scenario === "unverified" ? "needs-auth" : true },
          });
        }
        if (input === "/v1/hosts/host%2F1/harnesses/claude-native/accounts/default/check")
          return json({ signed_in: true });
        throw new Error(`Unexpected URL: ${input}`);
      });
      const props = renderDialog({ host, harness, harnessLabel: "Claude Code" });
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Sign in to Claude" }));
      if (scenario !== "linked" && scenario !== "shared") {
        expect(await screen.findByPlaceholderText("Claude Personal")).toBeVisible();
        await user.click(screen.getByRole("button", { name: "Continue" }));
      }
      const interrupted = scenario === "interrupted";
      await user.click(await screen.findByRole("button", { name: "Show terminal" }));
      await user.click(
        await screen.findByRole("button", {
          name: interrupted ? "Disconnect" : "Finish claude sign-in on host/1",
        }),
      );
      if (interrupted || scenario === "unverified") {
        expect(await screen.findByRole("alert")).toBeVisible();
        expect(props.onFixed).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(props.onFixed).toHaveBeenCalledOnce());
      }
      expect(writes).toEqual(
        scenario === "first"
          ? [{ host_id: host.host_id, harness, account_id: null, name: "Claude Personal" }]
          : [],
      );
    },
  );

  it("signs in on the selected host and refreshes readiness when the terminal ends", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url === "/v1/hosts/host%2F1/harnesses/refresh") {
        return json({ configured_harnesses: { "claude-native": true }, gateway_inference: null });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog({ harness: "claude-native", harnessLabel: "Claude Code" });
    const user = userEvent.setup();
    const signIn = await screen.findByRole("button", { name: "Sign in to Claude" });
    expect(screen.queryByRole("button", { name: "Copy login command" })).toBeNull();
    await user.click(signIn);
    await user.click(screen.getByRole("button", { name: "Show terminal" }));
    await user.click(
      await screen.findByRole("button", { name: "Finish claude sign-in on host/1" }),
    );
    await waitFor(() =>
      expect(props.onFixed).toHaveBeenCalledWith({
        configuredHarnesses: { "claude-native": true },
        credentialKind: "personal",
        gatewayInference: null,
      }),
    );
  });

  // TRIUNE-FULL-AUDIT-5ee3f8e79836c7
  it.skip("shows persistent guidance when copying a command fails", async () => {
    vi.mocked(copyText).mockRejectedValueOnce(new Error("clipboard unavailable"));
    renderDialog();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /Use Isaac/ }));
    await user.click(screen.getByRole("button", { name: "Copy triune setup" }));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith("Couldn't copy — select and copy manually.", {
        duration: 0,
      }),
    );
    expect(screen.getByRole("button", { name: "Copy triune setup" })).toHaveTextContent("Copy");
  });

  // TRIUNE-FULL-AUDIT-b1ee7a73bbfacc
  it.skip("keeps Codex open with an inline message when Check again is not ready", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/harnesses/refresh")) {
        return json({
          configured_harnesses: { "codex-native": "needs-auth" },
          gateway_inference: { "codex-native": false },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog();
    const user = userEvent.setup();

    await screen.findByRole("button", { name: "Copy login command" });

    expect(screen.getByText("codex login --device-auth")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Still not signed in on Local laptop.")).toBeVisible();
    expect(props.onFixed).not.toHaveBeenCalled();
    expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it.each([
    [
      "unsupported",
      {
        error: {
          code: "refresh_unsupported",
          message: "This host cannot refresh harness readiness immediately.",
        },
      },
      409,
    ],
    ["a gateway timeout", { detail: "host readiness refresh timed out" }, 504],
  ])("falls back to the hosts query when immediate refresh is %s", async (_case, body, status) => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/harnesses/refresh")) {
        return json(body, { status });
      }
      if (url === "/v1/hosts") {
        return json({
          hosts: [
            {
              host_id: "host/1",
              name: "Local laptop",
              owner: "me",
              status: "online",
              configured_harnesses: { "codex-native": true },
              gateway_inference: { "codex-native": false },
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const user = userEvent.setup();
    const props = renderDialog();

    await screen.findByRole("button", { name: "Copy login command" });
    await user.click(screen.getByRole("button", { name: "Check again" }));

    await waitFor(() =>
      expect(props.onFixed).toHaveBeenCalledWith({
        configuredHarnesses: { "codex-native": true },
        credentialKind: "personal",
        gatewayInference: { "codex-native": false },
      }),
    );
  });

  it("labels a gateway-backed refresh as Isaac even from the personal phase", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/harnesses/refresh")) {
        return json({
          configured_harnesses: { "codex-native": true },
          gateway_inference: { "codex-native": true },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog();
    const user = userEvent.setup();

    await screen.findByRole("button", { name: "Copy login command" });
    await user.click(screen.getByRole("button", { name: "Check again" }));

    await waitFor(() =>
      expect(props.onFixed).toHaveBeenCalledWith({
        configuredHarnesses: { "codex-native": true },
        credentialKind: "isaac",
        gatewayInference: { "codex-native": true },
      }),
    );
  });

  // TRIUNE-FULL-AUDIT-838a9f500f8c08
  it.skip("keeps credential choices available after a failed refresh", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/harnesses/refresh")) {
        return json({ detail: "Refresh failed." }, { status: 500 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    renderDialog();
    const user = userEvent.setup();

    await screen.findByRole("button", { name: "Copy login command" });
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy login command" })).toBeVisible();
  });

  it("sends one bodyless update per attempt and accepts a null version on retry", async () => {
    let updateRequests = 0;
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/install?update=true")) {
        expect(init).toEqual({ method: "POST" });
        updateRequests++;
        if (updateRequests === 1) return json({ detail: "Install failed" }, { status: 502 });
        return json({
          object: "harness_install",
          harness: "opencode-native",
          configured_harnesses: { "opencode-native": true },
          version: null,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog({
      mode: "update",
      harness: "opencode-native",
      harnessLabel: "OpenCode",
    });

    expect(screen.getByRole("heading", { name: "Updating OpenCode…" })).toBeVisible();
    expect(screen.getByText(/Updating OpenCode on Local laptop/)).toBeVisible();
    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(updateRequests).toBe(1);
    await userEvent.click(retry);
    await waitFor(() =>
      expect(props.onFixed).toHaveBeenCalledWith({
        configuredHarnesses: { "opencode-native": true },
        credentialKind: undefined,
      }),
    );
    expect(updateRequests).toBe(2);
    expect(authenticatedFetch).toHaveBeenCalledWith(
      "/v1/hosts/host%2F1/harnesses/opencode-native/install?update=true",
      { method: "POST" },
    );
  });

  it("installs without a body and then offers Isaac alongside other credentials", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/install")) {
        expect(init).toEqual({ method: "POST" });
        return json({
          object: "harness_install",
          harness: "codex-native",
          configured_harnesses: { "codex-native": "needs-auth" },
          version: "1.0.0",
        });
      }
      if (url.endsWith("/harnesses/refresh")) {
        expect(init).toEqual({ method: "POST" });
        return json({
          configured_harnesses: { "codex-native": true },
          gateway_inference: { "codex-native": true },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog({ mode: "install" });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Install" }));
    await user.click(await screen.findByRole("button", { name: /Use Isaac/ }));
    expect(
      await screen.findByRole("heading", { name: "Set up Isaac for Codex on Local laptop" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(props.onFixed).toHaveBeenCalled());
    expect(props.onFixed).toHaveBeenCalledWith({
      configuredHarnesses: { "codex-native": true },
      credentialKind: "isaac",
      gatewayInference: { "codex-native": true },
      version: "1.0.0",
    });
  });

  // TRIUNE-FULL-AUDIT-ab1c66b3f4b467
  it.skip.each([
    ["claude-native", "Claude Code"],
    ["codex-native", "Codex"],
    ["pi-native", "Pi"],
  ])("offers Isaac as an alternative for %s", (harness, harnessLabel) => {
    renderDialog({ harness, harnessLabel });

    expect(screen.getByRole("button", { name: /Use Isaac/ })).toBeVisible();
    if (harness === "pi-native") {
      expect(screen.queryByText("Sign in with your subscription")).toBeNull();
    }
  });

  // TRIUNE-FULL-AUDIT-2f3adcf95e078d
  it.skip("does not offer credential forms before installing a harness", () => {
    renderDialog({ mode: "install", harness: "pi-native", harnessLabel: "Pi" });

    expect(screen.getByRole("button", { name: "Install" })).toBeVisible();
    expect(screen.queryByLabelText("API key")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-4bc6ad763120f0
  it.skip("offers API key and gateway forms alongside subscription sign-in", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      throw new Error(`Unexpected URL: ${url}`);
    });
    renderDialog();
    expect(screen.getByText("Use an API key")).toBeVisible();
    expect(screen.getByText("Connect a gateway")).toBeVisible();
    expect(screen.getByPlaceholderText("Paste an API key")).toBeVisible();
    expect(screen.getByPlaceholderText(/Gateway base URL/)).toBeVisible();
    expect(screen.getByText("Sign in with your subscription")).toBeVisible();
  });

  it("installs OpenCode before showing its own provider login command", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/install")) {
        expect(init).toEqual({ method: "POST" });
        return json({
          object: "harness_install",
          harness: "opencode-native",
          configured_harnesses: { "opencode-native": "needs-auth" },
          version: "1.2.3",
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    renderDialog({ mode: "install", harness: "opencode-native", harnessLabel: "OpenCode" });
    const user = userEvent.setup();

    expect(screen.getByRole("heading", { name: "Install OpenCode" })).toBeVisible();
    expect(screen.getByText("Install OpenCode on Local laptop.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Install" }));

    expect(
      await screen.findByRole("heading", { name: "Sign in to OpenCode on Local laptop" }),
    ).toBeVisible();
    expect(screen.getByText("opencode auth login")).toBeVisible();
    expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
    expect(
      vi
        .mocked(authenticatedFetch)
        .mock.calls.some(([input]) => String(input).endsWith("/install")),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-0c20938c322beb
  it.skip("never shows credential forms for a cardless harness", async () => {
    renderDialog({ harness: "qwen-native", harnessLabel: "Qwen" });

    expect(await screen.findByText(/Enter \/auth/)).toBeVisible();
    expect(screen.queryByText("Use an API key")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Paste an API key")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-dafa0b51f192f0
  it.skip("routes an updated but unready harness back to credential choice", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/install?update=true")) {
        return json({
          object: "harness_install",
          harness: "codex-native",
          configured_harnesses: { "codex-native": "needs-auth" },
          version: "2.0.0",
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog({ mode: "update" });

    expect(
      await screen.findByText("Codex was updated but still needs to be set up on Local laptop."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /Use Isaac/ })).toBeVisible();
    expect(props.onFixed).not.toHaveBeenCalled();
  });

  it("passes the installed version to the ready notice", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/install?update=true")) {
        return json({
          object: "harness_install",
          harness: "opencode-native",
          configured_harnesses: { "opencode-native": true },
          version: "2.4.0",
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog({
      mode: "update",
      harness: "opencode-native",
      harnessLabel: "OpenCode",
    });

    await waitFor(() =>
      expect(props.onFixed).toHaveBeenCalledWith({
        configuredHarnesses: { "opencode-native": true },
        credentialKind: undefined,
        version: "2.4.0",
      }),
    );
  });

  it("uses the credential response directly without refreshing readiness", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/credential")) {
        expect(init?.method).toBe("POST");
        return json({
          object: "harness_credential",
          harness: "codex-native",
          configured_harnesses: { "codex-native": true },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const props = renderDialog();
    const user = userEvent.setup();

    await user.type(screen.getByPlaceholderText("Paste an API key"), "secret");
    await user.click(screen.getAllByRole("button", { name: "Save" })[0]);

    await waitFor(() =>
      expect(props.onFixed).toHaveBeenCalledWith({
        configuredHarnesses: { "codex-native": true },
        credentialKind: undefined,
      }),
    );
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith("Codex is ready on Local laptop.");
    expect(
      vi
        .mocked(authenticatedFetch)
        .mock.calls.every(([input]) => !String(input).endsWith("/refresh")),
    ).toBe(true);
  });

  it("disables Check again while the readiness request is in flight", async () => {
    let resolveRefresh: ((response: Response) => void) | undefined;
    const refresh = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/v1/harnesses") return json(catalog);
      if (url.endsWith("/credentials/detected")) return json({ credentials: [] });
      if (url.endsWith("/harnesses/refresh")) return refresh;
      throw new Error(`Unexpected URL: ${url}`);
    });
    renderDialog();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Use Isaac/ }));
    await user.click(screen.getByRole("button", { name: "Check again" }));

    expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();
    expect(
      vi
        .mocked(authenticatedFetch)
        .mock.calls.filter(([input]) => String(input).endsWith("/harnesses/refresh")),
    ).toHaveLength(1);
    resolveRefresh?.(
      json({
        configured_harnesses: { "codex-native": "needs-auth" },
        gateway_inference: null,
      }),
    );
    expect(await screen.findByRole("button", { name: "Check again" })).toBeEnabled();
  });

  // TRIUNE-FULL-AUDIT-1df94df8751866
  it.skip("includes reversed native aliases in credential families", async () => {
    renderDialog({ harness: "native-codex", harnessLabel: "Codex" });
    expect(screen.getByRole("button", { name: /Use Isaac/ })).toBeVisible();
    expect(screen.getByText("Sign in with your subscription")).toBeVisible();
  });
});
