// Modified for Triune.
import { DEFAULT_AGENT_STORAGE_KEY, readDefaultAgentId } from "@/lib/defaultAgentPreferences";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
// Integration tests for Settings → Harnesses: real per-host readiness
// derivation (harnessReadinessOnHost runs unmocked) driving the card status,
// Add dialog, default actions, and the details page. The host query, the
// host inventory, and the heavy composer/dialog imports are mocked so it renders
// without a backend.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/sessionsApi";
import * as identity from "@/lib/identity";
import type { HarnessIdentity } from "@/hooks/useHarnessIdentities";
import type { HarnessStartup, Host } from "@/hooks/useHosts";
import { SettingsHarnessesSection } from "./SettingsHarnessesSection";
import type * as HarnessFixModule from "./HarnessFixDialog";

vi.mock("@/hooks/useAvailableAgents", () => ({
  useAvailableAgents: () => ({
    data: [
      { id: "mine", name: "custom", display_name: "Custom", harness: "claude-native", mine: true },
      {
        id: "stock",
        name: "claude-native-ui",
        display_name: "Claude Code",
        harness: "claude-native",
        builtin: true,
      },
      {
        id: "fixture",
        name: "fixture",
        display_name: "Fixture",
        harness: "acp:fixture",
        builtin: true,
      },
    ],
  }),
}));

vi.mock("@/hooks/useViewerId", () => ({ useViewerId: () => "me" }));

let identities: HarnessIdentity[] = [];
vi.mock("@/hooks/useHarnessIdentities", async (importActual) => ({
  ...(await importActual()),
  useHarnessIdentities: () => ({ identities }),
}));

vi.mock("./SettingsAccountsSection", () => ({
  SettingsAccountsSection: ({ harness, hostId }: { harness: string; hostId: string }) => (
    <section aria-label={`Accounts for ${harness} on ${hostId}`} />
  ),
  RemovedMachineAccounts: ({ identities: items }: { identities: HarnessIdentity[] }) => (
    <ul aria-label="Removed">
      {items.map((item) => (
        <li key={item.id}>{item.name}</li>
      ))}
    </ul>
  ),
}));

const STARTUP: HarnessStartup = {
  command: "claude",
  resolved_path: "/opt/bin/claude",
  command_source: "config",
  arg_count: 4,
  args: ["--model", "opus", "--api-key", "synthetic-secret"],
  configured_command: "claude",
  configured_args: ["--model", "opus", "--api-key", "synthetic-secret"],
  environment: { inherit: true, variables: {}, unset: [] },
};
let startupData = STARTUP;
let startupError: ApiError | null = null;
const startupCalls = vi.fn();
const installHarness = vi.fn();
const storeCredential = vi.fn();
let hosts: Host[] = [];
vi.mock("@/hooks/useHosts", async (importActual) => ({
  ...(await importActual()),
  useHosts: () => {
    return useQuery({
      queryKey: ["hosts", { includeSandbox: false }],
      queryFn: async () => hosts,
      initialData: hosts,
    });
  },
  useHarnessVersion: () => ({ data: "2.7.1", isFetching: false }),
  useInstallHarness: () => ({ mutateAsync: installHarness }),
  useDetectedCredentials: () => ({ data: [] }),
  useStoreCredential: () => ({ isPending: false, mutateAsync: storeCredential }),
  useHostModelOptions: () => ({ data: [{ id: "model", displayName: "Model" }] }),
  useHarnessStartup: (hostId: string, harness: string) => {
    startupCalls(hostId, harness);
    return { data: startupError ? undefined : startupData, error: startupError, isPending: false };
  },
}));

// The "Set up" button is gated on the harness_install feature (like New Chat),
// so drive that flag through the server-info mock.
let harnessInstall = true;
vi.mock("@/lib/CapabilitiesContext", () => ({
  useServerInfo: () => ({
    features: { harness_install: harnessInstall },
    installable_harnesses: [
      "cursor-native",
      "grok",
      "deepseek-harness",
      "claude-native",
      "codex-native",
      "opencode-native",
      "pi-native",
      "qwen-native",
    ],
  }),
}));

// The real ComposerAgentIcon pulls in the whole composer; stub it to a marker.
vi.mock("@/shell/NewChatDialog", () => ({
  ComposerAgentIcon: () => <span data-testid="agent-icon" />,
}));

const fixDialogProps = vi.fn();
vi.mock("./HarnessFixDialog", async (importActual) => {
  const actual = await importActual<typeof HarnessFixModule>();
  return {
    ...actual,
    HarnessFixDialog: (props: HarnessFixModule.HarnessFixDialogProps) => {
      fixDialogProps(props);
      if (props.onBack) return <actual.HarnessFixDialog {...props} />;
      return props.open ? (
        <Dialog open onOpenChange={props.onOpenChange}>
          <DialogContent
            aria-describedby={undefined}
            data-testid="fix-dialog"
            data-harness={props.harness}
            data-host={props.host.host_id}
            data-mode={props.mode}
          >
            <DialogTitle>Fix harness</DialogTitle>
            <button type="button" onClick={() => props.onOpenChange(false)}>
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                props.onFixed({
                  configuredHarnesses: { [props.harness]: true },
                  credentialKind: "isaac",
                  gatewayInference: { [props.harness]: true },
                });
                props.onOpenChange(false);
              }}
            >
              Complete fix
            </button>
          </DialogContent>
        </Dialog>
      ) : null;
    },
  };
});

let location = "";
let navigateTo: (to: string) => void;
function LocationProbe() {
  const navigate = useNavigate();
  navigateTo = (to) => void navigate(to);
  const { pathname, search } = useLocation();
  location = pathname + search;
  return null;
}

function renderHarnesses(harness?: string, search = "") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(["harness-labels"], {
    labels: { "acp:fixture": "Fixture", grok: "Grok Build", future: "Future CLI", codex: "Codex" },
    acpHarnesses: new Set(["grok", "future"]),
    setupSteps: {
      grok: [
        { kind: "install", action: "install", status_key: "installed", command: "install-grok" },
        {
          kind: "auth",
          action: "command",
          status_key: null,
          login_harness: "grok",
          command: "grok login --device-auth",
        },
      ],
    },
    effortFamilies: {},
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <MemoryRouter
          initialEntries={[`/settings/harnesses${harness ? `/${harness}` : ""}${search}`]}
        >
          <LocationProbe />
          <SettingsHarnessesSection />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

const card = (harness: string) => screen.getByTestId(`harness-card-${harness}`);
const tab = (name: string | RegExp) => screen.getByRole("tab", { name });
const option = (harness: string) => screen.getByTestId(`harness-option-${harness}`);
function openAdd() {
  fireEvent.click(screen.getByTestId("harness-add"));
  return within(screen.getByRole("dialog", { name: "Add harness" }));
}

const ONLINE: Host = {
  host_id: "h1",
  name: "my-laptop",
  owner: "me",
  status: "online",
  configured_harnesses: { "claude-native": true, "codex-native": "needs-auth" },
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(DEFAULT_AGENT_STORAGE_KEY);
  cleanup();
  hosts = [];
  identities = [];
  harnessInstall = true;
  fixDialogProps.mockReset();
  installHarness.mockReset();
  storeCredential.mockReset();
  startupCalls.mockClear();
  startupData = STARTUP;
  startupError = null;
});

describe("Harnesses grid", () => {
  it("shows only the selected machine and switches everything with its tab", async () => {
    hosts = [
      ONLINE,
      {
        ...ONLINE,
        host_id: "lab",
        name: "Lab",
        configured_harnesses: {
          "codex-native": true,
          "cursor-native": "probe-failed",
          "qwen-native": "binary-missing",
          "pi-native": false,
        },
      },
    ];
    const user = userEvent.setup();
    renderHarnesses(undefined, "?host=lab&harness=codex-native");
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(tab(/^Lab/)).toHaveAttribute("aria-selected", "true");
    expect(tab(/^Lab/)).toHaveTextContent("Online");
    expect(
      within(screen.getByRole("tabpanel")).getByRole("heading", { name: "Set up on Lab" }),
    ).toBeVisible();
    const cards = () =>
      screen.getAllByRole("article").map((item) => [item.ariaLabel, item.dataset.hostId]);
    expect(cards()).toEqual([
      ["Codex", "lab"],
      ["Cursor", "lab"],
    ]);
    expect(screen.queryByRole("region", { name: /on h1$/ })).toBeNull();
    expect(screen.getByRole("region", { name: "Accounts for codex-native on lab" })).toBeVisible();
    expect(card("cursor-native")).toHaveTextContent("Version check failed");
    expect(screen.getByTestId("harness-settings-codex-native")).toHaveAttribute(
      "href",
      "/settings/harnesses/codex-native?host=lab",
    );
    await user.click(screen.getByRole("button", { name: "Set up Cursor on Lab" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-host", "lab");
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "setup");
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await user.click(tab(/^my-laptop/));
    expect(location).toBe("/settings/harnesses?host=h1");
    expect(cards()).toEqual([
      ["Claude Code", "h1"],
      ["Codex", "h1"],
    ]);
    expect(screen.queryByRole("region", { name: /on lab$/ })).toBeNull();
    expect(screen.queryByText(/all machines/i)).toBeNull();
  });

  it("opens the first online machine, pins it and never switches tabs by itself", async () => {
    hosts = [
      { ...ONLINE, host_id: "b", name: "Beta" },
      { ...ONLINE, host_id: "a", name: "Alpha", status: "offline" },
      { ...ONLINE, host_id: "c", name: "Gamma" },
    ];
    const client = renderHarnesses();
    expect(screen.getAllByRole("tab").map((item) => item.textContent)).toEqual([
      "AlphaOffline",
      "BetaOnline",
      "GammaOnline",
    ]);
    expect(location).toBe("/settings/harnesses?host=b");
    hosts = [{ ...hosts[0], status: "offline" }, hosts[1], hosts[2]];
    await client.refetchQueries({ queryKey: ["hosts"] });
    await waitFor(() => expect(tab(/^Beta/)).toHaveTextContent("Offline"));
    expect(tab(/^Beta/)).toHaveAttribute("aria-selected", "true");
    expect(location).toBe("/settings/harnesses?host=b");
  });

  it("closes a dialog instead of moving it when the machine changes underneath", async () => {
    hosts = [ONLINE, { ...ONLINE, host_id: "lab", name: "Lab" }];
    renderHarnesses(undefined, "?host=h1");
    fireEvent.click(screen.getByRole("button", { name: "Update Claude Code on my-laptop" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-host", "h1");
    act(() => navigateTo("/settings/harnesses?host=lab"));
    expect(screen.queryByRole("dialog")).toBeNull();
    openAdd();
    act(() => navigateTo("/settings/harnesses?host=h1"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("asks to connect a machine when there are none and keeps global settings", () => {
    renderHarnesses();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getByTestId("harness-no-host")).toHaveTextContent("No machines yet.");
    expect(screen.getByRole("combobox", { name: "New sessions use" })).toBeEnabled();
    expect(screen.queryByTestId("harness-add")).toBeNull();
  });

  it.each(["needs-auth", "auth-probe-failed"])(
    "keeps Codex and Claude configured when sign-in reports %s",
    (reason) => {
      hosts = [
        {
          ...ONLINE,
          harness_accounts: true,
          configured_harnesses: {
            "codex-native": reason,
            "claude-native": reason,
          },
        },
      ];
      renderHarnesses();
      for (const id of ["codex-native", "claude-native"]) {
        const group = within(card(id));
        expect(group.getByText("Configured")).toBeVisible();
        expect(group.queryByRole("button", { name: /Set up/ })).toBeNull();
        expect(group.queryByText(/Signed in/)).toBeNull();
        expect(group.getByRole("region", { name: `Accounts for ${id} on h1` })).toBeVisible();
      }
    },
  );

  it("shows an offline machine's last known setup without local actions", () => {
    hosts = [
      {
        ...ONLINE,
        status: "offline",
        configured_harnesses: { "claude-native": true, "cursor-native": "version-too-low" },
      },
      { ...ONLINE, host_id: "lab", name: "Lab" },
    ];
    identities = [
      {
        id: "personal",
        name: "Personal",
        harness: "codex-native",
        preferred: false,
        profiles: [{ host_id: "h1", account_id: null }],
      },
      {
        id: "old",
        name: "Old laptop",
        harness: "codex-native",
        preferred: false,
        profiles: [{ host_id: "missing", account_id: null }],
      },
    ];
    renderHarnesses(undefined, "?host=h1");
    expect(tab(/^my-laptop/)).toBeEnabled();
    expect(screen.getByTestId("harness-offline")).toHaveTextContent("my-laptop is offline.");
    expect(screen.getByRole("link", { name: "Open in Hosts" })).toHaveAttribute(
      "href",
      "/settings/hosts/h1",
    );
    expect(card("claude-native")).toHaveTextContent("Last known:Configured");
    expect(card("cursor-native")).toHaveTextContent("Last known:Out of date");
    expect(
      within(card("codex-native")).getByRole("region", { name: "Accounts for codex-native on h1" }),
    ).toBeVisible();
    for (const item of screen.getAllByRole("article")) {
      expect(within(item).queryByRole("button")).toBeNull();
      expect(within(item).queryByRole("link")).toBeNull();
    }
    expect(screen.queryByTestId("harness-add")).toBeNull();
    // Only accounts without any listed machine move out of the tabs.
    const removed = screen.getByRole("list", { name: "Removed" });
    expect(removed).toHaveTextContent(/^Old laptop$/);
    expect(screen.getByRole("tabpanel")).not.toContainElement(removed);
  });

  it("adds a harness on the selected machine without a machine choice", async () => {
    hosts = [
      ONLINE,
      { ...ONLINE, host_id: "lab", name: "Lab", configured_harnesses: { "codex-native": true } },
    ];
    renderHarnesses(undefined, "?host=lab");
    const add = openAdd();
    expect(add.getByText("Set up or repair a harness on Lab.")).toBeVisible();
    expect(add.queryByText("Machine")).toBeNull();
    expect(option("codex-native")).toHaveTextContent("Configured");
  });

  it("protects the active credential save from Back, Close, outside click and Escape", async () => {
    hosts = [ONLINE];
    let finish!: (result: unknown) => void;
    storeCredential.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const user = userEvent.setup();
    renderHarnesses();
    const add = openAdd();
    await user.click(add.getByRole("button", { name: "Set up Codex" }));
    await user.type(add.getByLabelText("API key"), "example");
    await user.click(add.getByTestId("harness-credential-save"));
    expect(add.getByRole("button", { name: "Back to harnesses" })).toBeDisabled();
    expect(add.getByRole("button", { name: "Close" })).toBeDisabled();
    expect(add.getByRole("button", { name: /Use Isaac/ })).toBeDisabled();
    await user.keyboard("{Escape}");
    fireEvent.pointerDown(document.body);
    expect(screen.getByRole("dialog", { name: "Set up Codex" })).toBeVisible();
    finish({ configured_harnesses: { "codex-native": true } });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(card("codex-native")).toHaveTextContent("Configured");
  });

  it.each([
    ["Set up Codex", "Set up Codex", "codeX"],
    ["Set up Gemini CLI", "Set up Gemini CLI", "gEm"],
    ["Add custom ACP", "Add custom ACP", "custom"],
    ["Set up Fixture", "Set up Fixture", "fixture"],
  ])(
    "returns from %s to the same dialog, search, scroll and keyboard focus",
    async (action, heading, query) => {
      hosts = [ONLINE];
      renderHarnesses();
      const user = userEvent.setup();
      const add = openAdd();
      const surface = screen.getByRole("dialog");
      fireEvent.change(add.getByRole("searchbox"), { target: { value: query } });
      add.getByTestId("harness-add-list").scrollTop = 73;
      add.getByRole("button", { name: action }).focus();
      await user.keyboard("{Enter}");
      expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1);
      expect(screen.getByRole("dialog", { name: heading })).toBe(surface);
      expect(add.queryByRole("searchbox")).toBeNull();
      expect(add.queryByTestId("harness-add-list")).toBeNull();
      expect(add.getByRole("button", { name: "Back to harnesses" })).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(screen.getByRole("dialog", { name: "Add harness" })).toBe(surface);
      expect(add.getByRole("searchbox")).toHaveValue(query);
      expect(add.getByTestId("harness-add-list").scrollTop).toBe(73);
      expect(add.getByRole("button", { name: action })).toHaveFocus();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.getByTestId("harness-add")).toHaveFocus());
    },
  );

  it("dismisses a setup page if its host goes offline instead of switching the installer", async () => {
    hosts = [
      { ...ONLINE, configured_harnesses: { "codex-native": false } },
      { ...ONLINE, host_id: "h2", name: "other" },
    ];
    const client = renderHarnesses();
    const add = openAdd();
    fireEvent.click(add.getByRole("button", { name: "Set up Codex" }));
    expect(add.getByRole("button", { name: "Install" })).toBeEnabled();
    hosts = [{ ...hosts[0], status: "offline" }, hosts[1]];
    await client.refetchQueries({ queryKey: ["hosts"] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(installHarness).not.toHaveBeenCalled();
    expect(tab(/^my-laptop/)).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("harness-add")).toBeNull();
  });

  it("ignores a late credential completion after switching to a new host", async () => {
    hosts = [ONLINE, { ...ONLINE, host_id: "h2", name: "other" }];
    let finish!: (result: unknown) => void;
    storeCredential.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const user = userEvent.setup();
    const client = renderHarnesses();
    const add = openAdd();
    await user.click(add.getByRole("button", { name: "Set up Codex" }));
    await user.type(add.getByLabelText("API key"), "example");
    await user.click(add.getByTestId("harness-credential-save"));
    hosts = [hosts[1]];
    await client.refetchQueries({ queryKey: ["hosts"] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("harness-no-host")).toHaveTextContent("unavailable");
    await user.click(tab(/^other/));
    const next = openAdd();
    finish({ configured_harnesses: { "codex-native": true } });
    await user.type(next.getByRole("searchbox"), "Codex");
    expect(next.getByRole("button", { name: "Set up Codex" })).toBeEnabled();
    expect(screen.getByRole("dialog", { name: "Add harness" })).toHaveTextContent("other");
  });

  it("holds the busy page until the installer finishes and keeps Escape available", async () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "codex-native": false } }];
    let finish!: (value: unknown) => void;
    installHarness.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const user = userEvent.setup();
    renderHarnesses();
    await user.click(screen.getByTestId("harness-add"));
    await user.click(screen.getByRole("button", { name: "Set up Codex" }));
    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(screen.getByRole("button", { name: "Back to harnesses" })).toBeDisabled();
    expect(installHarness).toHaveBeenCalledOnce();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByTestId("harness-add")).toHaveFocus());
    finish({ configured_harnesses: { "codex-native": true } });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("requires update confirmation and closes Add after the host confirms readiness", async () => {
    hosts = [
      {
        ...ONLINE,
        harness_update: true,
        configured_harnesses: { "codex-native": "version-too-low" },
      },
    ];
    installHarness.mockResolvedValueOnce({ configured_harnesses: { "codex-native": true } });
    renderHarnesses();
    const user = userEvent.setup();
    const add = openAdd();
    await user.click(add.getByRole("button", { name: "Set up Codex" }));
    expect(installHarness).not.toHaveBeenCalled();
    await user.click(add.getByRole("button", { name: "Update" }));
    expect(installHarness).toHaveBeenCalledExactlyOnceWith("codex-native");
    expect(await screen.findByTestId("harness-card-codex-native")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("preselects the linked online host and keeps it after returning to the grid", () => {
    hosts = [ONLINE, { ...ONLINE, host_id: "host & two", name: "session-host" }];
    renderHarnesses("claude-native", "?host=host%20%26%20two&tab=settings");
    expect(startupCalls).toHaveBeenCalledWith("host & two", "claude-native");
    fireEvent.click(screen.getByRole("link", { name: /Harnesses/ }));
    expect(tab(/^session-host/)).toHaveAttribute("aria-selected", "true");
    expect(location).toBe("/settings/harnesses?host=host%20%26%20two");
  });

  it.each(["offline", "unavailable"] as const)(
    "holds the linked selection when the machine is %s until the user switches",
    async (status) => {
      hosts = [ONLINE];
      if (status === "offline") {
        hosts.push({ ...ONLINE, name: "Linked laptop", host_id: "linked", status });
      }
      const user = userEvent.setup();
      renderHarnesses("claude-native", "?host=linked&tab=settings");
      const notice = status === "offline" ? "harness-offline" : "harness-no-host";
      expect(screen.getByTestId(notice)).toHaveTextContent(status);
      if (status === "offline") {
        expect(screen.getByRole("tabpanel")).toHaveTextContent(
          "On Linked laptopLast known:Configured",
        );
      }
      expect(startupCalls).not.toHaveBeenCalled();

      await user.click(tab(/^my-laptop/));
      expect(startupCalls).toHaveBeenCalledWith(ONLINE.host_id, "claude-native");
      expect(screen.getByRole("link", { name: /Harnesses/ })).toHaveAttribute(
        "href",
        `/settings/harnesses?host=${ONLINE.host_id}`,
      );
    },
  );

  it("follows the selected machine while it disconnects and returns", async () => {
    const linked = { ...ONLINE, host_id: "linked", name: "Linked laptop" };
    hosts = [ONLINE, linked];
    const client = renderHarnesses(undefined, "?host=linked");
    expect(
      within(card("claude-native")).getByRole("link", { name: /Linked laptop/ }),
    ).toBeVisible();

    hosts = [ONLINE, { ...linked, status: "offline" }];
    await client.refetchQueries({ queryKey: ["hosts"] });
    expect(await screen.findByTestId("harness-offline")).toBeVisible();
    expect(tab(/^Linked laptop/)).toHaveAttribute("aria-selected", "true");
    expect(within(card("claude-native")).queryByRole("link")).toBeNull();

    hosts = [ONLINE, linked];
    await client.refetchQueries({ queryKey: ["hosts"] });
    await waitFor(() => expect(screen.queryByTestId("harness-offline")).toBeNull());
    expect(screen.getByTestId("harness-add")).toBeEnabled();
  });

  it("shows configured credentials and offers sign-in for a missing credential in Add", () => {
    hosts = [ONLINE];
    renderHarnesses();

    expect(within(card("claude-native")).getByText("Configured")).toBeTruthy();
    expect(within(card("claude-native")).queryByText("· Signed in")).toBeNull();
    expect(screen.queryByTestId("harness-action-claude-native")).toBeNull();

    expect(card("codex-native")).toHaveTextContent("Configured");
    const add = openAdd();
    expect(within(option("codex-native")).getByText("Missing credentials")).toBeVisible();
    fireEvent.click(add.getByRole("button", { name: "Set up Codex" }));
    expect(add.getByRole("heading", { name: "Set up Codex" })).toBeVisible();
    expect(add.getByText("codex login --device-auth")).toBeVisible();
    expect(installHarness).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-52bb3510ee1148
  it("opens install for a not-installed harness on the selected host", () => {
    hosts = [
      ONLINE,
      {
        ...ONLINE,
        host_id: "h2",
        name: "other",
        configured_harnesses: { "codex-native": "binary-missing" },
      },
    ];
    renderHarnesses(undefined, "?host=h2");
    const add = openAdd();
    fireEvent.change(add.getByRole("searchbox"), { target: { value: "codeX" } });
    expect(option("codex-native")).toHaveTextContent("Not installed");

    fireEvent.click(screen.getByTestId("harness-action-codex-native"));

    expect(add.getByText("Install Codex on other.")).toBeVisible();
    expect(add.getByRole("button", { name: "Install" })).toBeEnabled();
    expect(installHarness).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("searchbox")).toHaveValue("codeX");
    // Setup on another machine does not add a card here.
    expect(screen.queryByTestId("harness-card-codex-native")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-0732a388387f4a
  it("shows the host Node prerequisite before DeepSeek setup", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "deepseek-harness": "version-too-low" } }];
    renderHarnesses("deepseek-harness", "?tab=settings");
    expect(screen.getByText(/Install Node.js 24.9 or later/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(screen.getByRole("button", { name: "Set up" })).toBeEnabled();
  });

  // TRIUNE-FULL-AUDIT-d6693d212779ff
  it("offers manual setup for a missing Cursor installation", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "cursor-native": "binary-missing" } }];
    renderHarnesses();

    const add = openAdd();
    fireEvent.click(add.getByRole("button", { name: "Set up Cursor" }));
    expect(add.getByRole("button", { name: "Check again" })).toBeVisible();
    expect(add.queryByRole("button", { name: "Install" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-d459275765cf87
  it.skip("uses the existing inventory label instead of guessing a personal subscription", () => {
    hosts = [{ ...ONLINE, gateway_inference: { "claude-native": false } }];
    renderHarnesses();

    expect(within(card("claude-native")).queryByText("· Signed in")).toBeNull();
    expect(within(card("claude-native")).queryByText(/Personal subscription/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-a148d8104ead97
  it("offers a readiness check instead of a blind installation on an older host", () => {
    // Older host: configured_harnesses null → every harness is readiness-unknown.
    hosts = [{ ...ONLINE, configured_harnesses: null }];
    renderHarnesses();

    expect(screen.queryByTestId("harness-card-claude-native")).toBeNull();
    const add = openAdd();
    expect(add.getByRole("button", { name: "Set up Claude Code" })).toBeVisible();
    expect(option("claude-native")).toHaveTextContent("Readiness unknown");
    expect(add.queryByRole("button", { name: "Install Claude Code" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-aac54df22ef4e7
  it("keeps status visible and gates setup and update when harness_install is disabled", () => {
    // Flag off + binary-missing: the setup dialog would be a dead end (no
    // runnable install step), so we show status only — matching New Chat.
    harnessInstall = false;
    hosts = [
      {
        ...ONLINE,
        configured_harnesses: { "claude-native": true, "codex-native": "binary-missing" },
      },
    ];
    renderHarnesses();

    expect(
      within(card("claude-native")).getByRole("button", {
        name: /Update Claude Code on my-laptop/,
      }),
    ).toBeDisabled();
    openAdd();
    expect(option("codex-native")).toHaveTextContent("Not installed");
    expect(screen.queryByTestId("harness-action-codex-native")).toBeNull();
    expect(screen.queryByTestId("harness-settings-codex-native")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-f5112ab13e4a37
  it("opens a single offline machine under its own header", () => {
    hosts = [{ ...ONLINE, status: "offline" }];
    renderHarnesses();

    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(tab(/^my-laptop/)).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("harness-offline")).toBeVisible();
    expect(screen.queryByTestId("harness-add")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-6630a8daa9487b
  it("searches native, catalog ACP and editable ACP suggestions together", () => {
    hosts = [ONLINE];
    renderHarnesses();
    const add = openAdd();
    const search = add.getByRole("searchbox");
    expect(option("claude-native")).toHaveTextContent("Configured");
    expect(add.getAllByText("Codex")).toHaveLength(1);
    fireEvent.change(search, { target: { value: " FuTuRe " } });
    expect(add.getByText("Future CLI")).toBeVisible();
    expect(add.queryByText("Claude Code")).toBeNull();
    fireEvent.change(search, { target: { value: "gemini" } });
    expect(add.getByRole("button", { name: "Set up Gemini CLI" })).toBeVisible();
    fireEvent.change(search, { target: { value: "unlisted agent" } });
    expect(add.getByRole("button", { name: "Add custom ACP" })).toBeVisible();
  });

  it("shows native and server ACP setups, without managed actions for custom ACP", () => {
    hosts = [
      {
        ...ONLINE,
        configured_harnesses: { ...ONLINE.configured_harnesses, "acp:fixture": true, grok: true },
      },
    ];
    renderHarnesses();
    expect(card("claude-native")).toBeTruthy();
    expect(card("grok")).toHaveTextContent("Grok Build");
    expect(card("codex-native")).toHaveTextContent("Configured");
    expect(card("acp:fixture")).toHaveTextContent("Fixture");
    expect(within(card("acp:fixture")).queryByRole("button", { name: "Update" })).toBeNull();
    fireEvent.click(screen.getByTestId("harness-settings-acp:fixture"));
    expect(screen.getByRole("heading", { name: "Fixture" })).toBeVisible();
    expect(screen.getByText(/Update and sign in through/)).toBeVisible();
    expect(startupCalls).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-3b0671e816a0fa
  it("chooses defaults from all online machines without an extra harness star", async () => {
    hosts = [
      { ...ONLINE, configured_harnesses: {} },
      { ...ONLINE, host_id: "h2", name: "Studio" },
    ];
    localStorage.setItem(DEFAULT_AGENT_STORAGE_KEY, "mine");
    renderHarnesses();
    const selector = screen.getByRole("combobox", { name: "New sessions use" });
    expect(selector).toHaveTextContent("Custom");
    expect(screen.getByRole("tabpanel")).not.toContainElement(selector);
    expect(screen.getByText("Applies to every machine.")).toBeVisible();
    expect(screen.queryByTestId("harness-default-claude-native")).toBeNull();
    const user = userEvent.setup();
    await user.click(selector);
    await user.click(screen.getByRole("option", { name: "Claude Code" }));
    expect(selector).toHaveTextContent("Claude Code");
    expect(readDefaultAgentId()).toBe("stock");
    await user.click(selector);
    await user.click(screen.getByRole("option", { name: "Last used" }));
    expect(selector).toHaveTextContent("Last used");
    expect(readDefaultAgentId()).toBeNull();
  });
});

describe("Harness card navigation", () => {
  // TRIUNE-FULL-AUDIT-796799136d6bb0
  it("opens general controls directly from the card", () => {
    hosts = [ONLINE];
    renderHarnesses();

    fireEvent.click(
      within(card("claude-native")).getByRole("link", { name: /General settings for Claude Code/ }),
    );
    expect(screen.getByRole("combobox", { name: "Default model" })).toBeVisible();
    expect(startupCalls).toHaveBeenLastCalledWith(ONLINE.host_id, "claude-native");
  });

  // TRIUNE-FULL-AUDIT-c1acc11c124e35
  it("opens the model settings from the card's gear", () => {
    hosts = [ONLINE];
    renderHarnesses();

    fireEvent.click(screen.getByTestId("harness-settings-claude-native"));
    expect(screen.getByRole("combobox", { name: "Default model" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Accounts" })).toBeNull();
  });

  it("opens Accounts for the selected machine and harness", () => {
    hosts = [ONLINE, { ...ONLINE, host_id: "profile-host", harness_accounts: true }];
    harnessInstall = false;
    renderHarnesses("claude-native", "?host=profile-host&tab=settings");
    expect(screen.getByRole("link", { name: "Manage accounts" })).toHaveAttribute(
      "href",
      "/settings/harnesses?host=profile-host&harness=claude-native",
    );
  });

  // TRIUNE-FULL-AUDIT-e5778a19fcb21d
  it("updates the selected host from a configured card without navigating", async () => {
    hosts = [ONLINE, { ...ONLINE, host_id: "h2", name: "Lab", harness_update: true }];
    renderHarnesses(undefined, "?host=h2");
    const update = within(card("claude-native")).getByRole("button", {
      name: "Update Claude Code on Lab",
    });
    await userEvent.hover(update);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Update Claude Code on Lab");
    fireEvent.click(update);
    const dialog = screen.getByTestId("fix-dialog");
    expect(dialog).toHaveAttribute("data-host", "h2");
    expect(dialog).toHaveAttribute("data-mode", "update");
    expect(startupCalls).not.toHaveBeenCalled();
  });

  it("keeps an unavailable saved agent visible until the owner clears it", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "codex-native": true } }];
    localStorage.setItem(DEFAULT_AGENT_STORAGE_KEY, "stock");
    renderHarnesses();
    expect(screen.getByRole("combobox", { name: "New sessions use" })).toHaveTextContent(
      "Claude Code (unavailable)",
    );
    expect(screen.queryByTestId("harness-default-codex-native")).toBeNull();
    expect(readDefaultAgentId()).toBe("stock");
  });

  it.each([false, undefined])(
    "opens manual update guidance when update support is %s",
    async (supported) => {
      hosts = [{ ...ONLINE, harness_update: supported }];
      renderHarnesses();
      const update = within(card("claude-native")).getByRole("button", {
        name: /Update Claude Code on my-laptop/,
      });
      await userEvent.hover(update);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(/manual update/);
      fireEvent.click(update);
      expect(fixDialogProps).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mode: "update",
          host: expect.objectContaining({ harness_update: false }),
        }),
      );
    },
  );

  it("allows sign-in from settings when the host only checks installation", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "qwen-native": true } }];
    renderHarnesses();
    expect(card("qwen-native")).not.toHaveTextContent("Signed in");
    fireEvent.click(screen.getByTestId("harness-settings-qwen-native"));
    fireEvent.click(screen.getByRole("button", { name: "Set up sign-in" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "reconfigure");
  });

  it("keeps an installed CLI with unverified sign-in accessible in Add without reinstalling", async () => {
    hosts = [
      {
        ...ONLINE,
        configured_harnesses: { grok: true },
        managed_harnesses: ["grok"],
        login_harnesses: ["grok"],
      },
    ];
    renderHarnesses();
    expect(card("grok")).toHaveTextContent("Installed");
    expect(card("grok")).not.toHaveTextContent("Configured");
    const add = openAdd();
    expect(option("grok")).toHaveTextContent("Sign-in unverified");
    await userEvent.click(add.getByRole("button", { name: "Set up Grok Build" }));
    expect(add.getByRole("button", { name: "Sign in to Grok Build" })).toBeEnabled();
    expect(add.queryByRole("button", { name: "Install" })).toBeNull();
    expect(installHarness).not.toHaveBeenCalled();
  });
});

describe("Harness details", () => {
  it("shows the header, gateway credential, and launch settings for an installed harness", () => {
    hosts = [{ ...ONLINE, gateway_inference: { "claude-native": true } }];
    renderHarnesses("claude-native");

    expect(screen.getByRole("heading", { name: "Claude Code" })).toBeTruthy();
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(screen.getByText("Isaac")).toBeTruthy();
    expect(screen.getByText("Databricks-managed credential via the Unity Gateway")).toBeTruthy();
    expect(screen.getByText("/opt/bin/claude")).toBeTruthy();
    for (const arg of STARTUP.args ?? []) expect(screen.getAllByText(arg)).toHaveLength(1);
    expect(screen.getByText(/Sessions and workspaces may override/)).toBeTruthy();
    expect(screen.getByText(/harness.claude-native in ~\/.omnigent\/config.yaml/)).toBeTruthy();
  });

  it("keeps the Isaac label", () => {
    hosts = [{ ...ONLINE, gateway_inference: { "claude-native": true } }];
    renderHarnesses();

    expect(within(card("claude-native")).getByText("· Isaac")).toBeTruthy();
    fireEvent.click(screen.getByTestId("harness-settings-claude-native"));
    expect(screen.getByText("Isaac")).toBeTruthy();
    expect(screen.getByText("Databricks-managed credential via the Unity Gateway")).toBeTruthy();
  });

  it("checks the machine login before showing cached success and keeps profiles reachable", async () => {
    hosts = [{ ...ONLINE, harness_accounts: true }];
    const request = vi
      .spyOn(identity, "authenticatedFetch")
      .mockResolvedValueOnce(Response.json({ detail: "timeout" }, { status: 504 }))
      .mockResolvedValueOnce(Response.json({ signed_in: false }));
    const client = renderHarnesses("claude-native");
    expect(screen.queryByText(/Signed in/)).toBeNull();
    expect(await screen.findByText("Couldn’t verify sign-in")).toBeVisible();
    expect(screen.queryByText(/Signed in/)).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Set up" })).toBeNull();
    expect(screen.getByRole("link", { name: "Manage accounts" })).toHaveAttribute(
      "href",
      "/settings/harnesses?host=h1&harness=claude-native",
    );
    hosts = [
      {
        ...hosts[0],
        configured_harnesses: { "claude-native": "needs-auth", "native-claude": "needs-auth" },
      },
    ];
    fireEvent.click(screen.getByRole("button", { name: "Check sign-in" }));
    expect(await screen.findByText(/machine login on my-laptop/)).toBeVisible();
    expect(
      client.getQueryData<Host[]>(["hosts", { includeSandbox: false }])?.[0].configured_harnesses,
    ).toEqual(hosts[0].configured_harnesses);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledWith(
      "/v1/hosts/h1/harnesses/claude-native/accounts/default/check",
      expect.objectContaining({ method: "POST" }),
    );
    expect(screen.queryByText("Configured")).toBeNull();
    expect(screen.queryByRole("button", { name: "Set up" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "reconfigure");
  });

  it("keeps sign-in recovery separate from CLI repair", async () => {
    hosts = [
      {
        ...ONLINE,
        harness_accounts: true,
        configured_harnesses: { "claude-native": "auth-probe-failed" },
      },
    ];
    const request = vi
      .spyOn(identity, "authenticatedFetch")
      .mockResolvedValueOnce(Response.json({ signed_in: true }));
    renderHarnesses("claude-native");
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Set up" })).toBeNull();
    expect(screen.queryByText(/Signed in|Version check failed/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check sign-in" }));
    expect(await screen.findByText("Signed in")).toBeVisible();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("uses the credential card as the warning for a missing credential", () => {
    hosts = [ONLINE];
    renderHarnesses("codex-native");

    expect(screen.queryByText(/Codex can’t sign in on my-laptop/)).toBeNull();
    expect(
      screen.getByText(
        "No ChatGPT account or API key on my-laptop, so new sessions can’t use Codex.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Not signed in")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Set up" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Reconfigure credential" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c44b96094ece24
  it("opens guided setup from the details header when credentials are missing", () => {
    hosts = [ONLINE];
    renderHarnesses("codex-native");
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "setup");
  });

  // TRIUNE-FULL-AUDIT-dcd8d1499cc882
  it.skip("shows the installed version and opens Update for a configured harness", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "codex-native": true } }];
    renderHarnesses("codex-native");
    expect(screen.getByText("2.7.1").parentElement).toHaveTextContent("Configured");
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "update");
  });

  // TRIUNE-AUDIT-20261203-168
  it("uses Set up for an outdated harness", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "codex-native": "version-too-low" } }];
    renderHarnesses("codex-native");

    expect(
      screen.getByText(
        "Codex is out of date on my-laptop. Update it so new sessions can use Codex.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Not signed in")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "setup");
  });

  // TRIUNE-FULL-AUDIT-355ea30671548c
  it.skip("uses Set up for a not-installed Cursor harness", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "cursor-native": "binary-missing" } }];
    renderHarnesses("cursor-native");

    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "setup");
  });

  // TRIUNE-FULL-AUDIT-10766c0d182786
  it.skip("opens manual update guidance for an outdated Cursor harness", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "cursor-native": "version-too-low" } }];
    renderHarnesses("cursor-native");

    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "setup");
  });

  // TRIUNE-FULL-AUDIT-db28dfdd9e09bf
  it.skip("uses Set up for Cursor needs-auth", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "cursor-native": "needs-auth" } }];
    renderHarnesses("cursor-native");

    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "setup");
  });

  it("uses generic credential copy for Pi needs-auth", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "pi-native": "needs-auth" } }];
    renderHarnesses("pi-native");

    expect(
      screen.getByText(
        "No API key or gateway credential on my-laptop, so new sessions can’t use Pi.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/No Claude subscription or API key/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-334ab5a2ba377d
  it.skip("uses Claude credential copy for Claude needs-auth", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "claude-native": "needs-auth" } }];
    renderHarnesses("claude-native");

    expect(
      screen.getByText(
        "No Claude subscription or API key on my-laptop, so new sessions can’t use Claude Code.",
      ),
    ).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-7c41e6d0361b2b
  it.skip("never calls a missing binary reconfiguration", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "codex-native": "binary-missing" } }];
    renderHarnesses("codex-native");

    expect(screen.getByText("Not installed")).toBeVisible();
    expect(screen.queryByText("Needs reconfiguration")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-21c0e8e15d6f46
  it.skip("keeps an unconfigured credential family on the install path", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "codex-native": false } }];
    renderHarnesses("codex-native");

    expect(screen.getByText("Not configured")).toBeVisible();
    expect(screen.getByText(/Codex isn’t set up on my-laptop/)).toBeTruthy();
    expect(screen.queryByText("Not signed in")).toBeNull();
    expect(screen.queryByText(/No ChatGPT account or API key on my-laptop/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(screen.getByTestId("fix-dialog")).toHaveAttribute("data-mode", "setup");
  });

  it("uses dedicated recovery copy for a readiness error", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "codex-native": "readiness-error" } }];
    renderHarnesses("codex-native");

    expect(
      screen.getByText("Codex isn’t working on my-laptop. Run setup again to fix it."),
    ).toBeTruthy();
    expect(screen.queryByText(/credential is missing/)).toBeNull();
  });

  it("applies the fixed readiness immediately", () => {
    hosts = [ONLINE];
    const queryClient = renderHarnesses("codex-native");
    const hostsKey = ["hosts", { includeSandbox: false }];
    queryClient.setQueryData(hostsKey, [ONLINE]);

    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    fireEvent.click(screen.getByRole("button", { name: "Complete fix" }));

    expect(screen.getByText("· Isaac")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reconfigure" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reconfigure credential" })).toBeNull();
    expect(queryClient.getQueryData<Host[]>(hostsKey)?.[0].configured_harnesses).toEqual({
      "codex-native": true,
    });
    expect(queryClient.getQueryData<Host[]>(hostsKey)?.[0].gateway_inference).toEqual({
      "codex-native": true,
    });
  });

  // TRIUNE-FULL-AUDIT-aa23a2408d2e78
  it.skip("keeps the original broken detail when harness_install is disabled", () => {
    harnessInstall = false;
    hosts = [ONLINE];
    renderHarnesses("codex-native");

    expect(screen.getByText(/Set up Codex on my-laptop/)).toBeTruthy();
    expect(screen.queryByText("Machine")).toBeNull();
    expect(screen.queryByRole("tab", { name: /MCP servers/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reconfigure" })).toBeNull();
    expect(screen.queryByText("Not signed in")).toBeNull();
    expect(screen.queryByText(/No ChatGPT account or API key on my-laptop/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-101cd7c222d0de
  it.skip("keeps the working detail unchanged when harness_install is disabled", () => {
    harnessInstall = false;
    hosts = [{ ...ONLINE, gateway_inference: { "claude-native": true } }];
    renderHarnesses("claude-native");

    expect(screen.getByText("Unity Gateway")).toBeTruthy();
    expect(screen.queryByText("Isaac")).toBeNull();
    expect(screen.queryByText("Machine")).toBeNull();
  });

  it("hides fix actions for a managed sandbox host", () => {
    hosts = [{ ...ONLINE, sandbox_provider: "modal" }];
    renderHarnesses("codex-native");

    expect(screen.queryByRole("button", { name: "Reconfigure" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reconfigure credential" })).toBeNull();
    expect(screen.queryByTestId("fix-dialog")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-1a347db08227f3
  it.skip("falls back to the grid for an unknown harness slug", () => {
    hosts = [ONLINE];
    renderHarnesses("not-a-harness");

    expect(screen.getByRole("heading", { name: "Harnesses" })).toBeTruthy();
  });
});

describe("Launch settings compatibility", () => {
  it.each(["claude-native", "codex-native"])(
    "shows one startup configuration with separate env values and arguments for %s",
    (harness) => {
      hosts = [{ ...ONLINE, configured_harnesses: { [harness]: true } }];
      startupData = {
        ...STARTUP,
        command: "isaac",
        resolved_path: "/opt/bin/isaac",
        args: ["codex", "--", ""],
        configured_command: "/usr/bin/env",
        configured_args: [
          "-i",
          "-u",
          "REMOVED",
          "TOKEN=synthetic-secret=with spaces",
          "EMPTY=",
          "isaac",
          "codex",
          "--",
          "",
        ],
        environment: {
          inherit: false,
          variables: { TOKEN: "synthetic-secret=with spaces", EMPTY: "" },
          unset: ["REMOVED"],
        },
      };
      renderHarnesses(harness);
      const startupSection = screen
        .getByRole("heading", { name: "Startup configuration" })
        .closest("section")!;
      expect(
        within(startupSection)
          .getAllByRole("heading", { level: 3 })
          .map((heading) => heading.textContent),
      ).toEqual(["Command", "Environment", "Arguments"]);
      expect(within(startupSection).getByText("/opt/bin/isaac")).toBeTruthy();
      const envSection = within(startupSection)
        .getByRole("heading", { name: "Environment" })
        .closest("div")!;
      expect(within(envSection).getByText("TOKEN")).toBeTruthy();
      expect(within(envSection).getByText("synthetic-secret=with spaces")).toBeTruthy();
      expect(within(envSection).getByText("EMPTY")).toBeTruthy();
      expect(within(envSection).getByText('""')).toBeTruthy();
      expect(within(envSection).getByText("Inherited environment cleared.")).toBeTruthy();
      expect(within(envSection).getByText("REMOVED")).toBeTruthy();
      const argsSection = within(startupSection)
        .getByRole("heading", { name: "Arguments" })
        .closest("div")!;
      expect(
        within(argsSection)
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      ).toEqual(["codex", "--", '""']);
      expect(screen.queryByText("Configured invocation")).toBeNull();
      expect(screen.queryByText("Environment overrides")).toBeNull();
      expect(screen.queryByText("Startup arguments")).toBeNull();
      expect(screen.queryByText("/usr/bin/env")).toBeNull();
      expect(screen.queryByText("TOKEN=synthetic-secret=with spaces")).toBeNull();
      expect(screen.getAllByText("synthetic-secret=with spaces")).toHaveLength(1);
      expect(screen.getByText(/not a running session's full command or environment/)).toBeTruthy();
    },
  );

  it("does not invent env settings for an opaque env wrapper", () => {
    hosts = [ONLINE];
    startupData = {
      ...STARTUP,
      command: "/usr/bin/env",
      resolved_path: "/usr/bin/env",
      args: ["-S", "TOKEN=synthetic-secret isaac codex --"],
      configured_command: "/usr/bin/env",
      configured_args: ["-S", "TOKEN=synthetic-secret isaac codex --"],
      environment: null,
    };
    renderHarnesses("claude-native");
    expect(screen.getByText(/Cannot separate environment values/)).toBeTruthy();
    expect(screen.getByText("/usr/bin/env")).toBeTruthy();
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "-S",
      "TOKEN=synthetic-secret isaac codex --",
    ]);
    expect(screen.queryByText("Inherited values are not listed.")).toBeNull();
    expect(screen.queryByText("Configured invocation")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-beff531b3e8051
  it.skip("requests an update when the host reports args without env metadata", () => {
    hosts = [ONLINE];
    startupData = { ...STARTUP, configured_args: undefined, environment: undefined };
    renderHarnesses("claude-native");
    expect(screen.getByText("Update my-laptop to see environment settings.")).toBeTruthy();
    expect(screen.queryByText("Configured invocation")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-40df8fbc61003b
  it.skip("asks for a host update when an older host reports only the argument count", () => {
    hosts = [ONLINE];
    startupData = { ...STARTUP, args: null, configured_args: null, environment: null };
    renderHarnesses("claude-native");
    expect(
      screen.getByText("4 configured arguments. Update my-laptop to view values."),
    ).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-1864a3ebd4d3bf
  it.skip.each([404, 501, 502])("keeps the credential when startup returns %s", (status) => {
    hosts = [ONLINE];
    startupError = new ApiError("unavailable", status, null);
    renderHarnesses("claude-native");
    expect(screen.getByText("Signed in")).toBeTruthy();
    expect(screen.queryByText("Startup configuration")).toBeNull();
    if (status === 501)
      expect(screen.getByText("Update my-laptop to see launch settings.")).toBeTruthy();
    if (status === 502)
      expect(screen.getByText("Couldn't load launch settings from my-laptop.")).toBeTruthy();
    if (status === 404) expect(screen.queryByText(/launch settings/)).toBeNull();
  });

  it("opens General for the chosen machine and switches machine there", async () => {
    hosts = [ONLINE, { ...ONLINE, host_id: "h2", name: "second-host" }];
    renderHarnesses();
    fireEvent.click(
      within(card("claude-native")).getByRole("link", { name: /General.*my-laptop/ }),
    );
    expect(startupCalls).toHaveBeenLastCalledWith("h1", "claude-native");
    await userEvent.click(tab(/^second-host/));
    expect(startupCalls).toHaveBeenLastCalledWith("h2", "claude-native");
  });
});
