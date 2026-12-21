// Modified for Triune.
import { DEFAULT_AGENT_STORAGE_KEY, readDefaultAgentId } from "@/lib/defaultAgentPreferences";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
// Integration tests for Settings → Harnesses: real per-host readiness
// derivation (harnessReadinessOnHost runs unmocked) driving the card status,
// Add dialog, default actions, and the details page. The host query, the
// host inventory, and the heavy composer/dialog imports are mocked so it renders
// without a backend.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SkillContent } from "@/hooks/useSkillContent";
import type { HarnessInventory } from "@/hooks/useHarnessInventory";
import * as identity from "@/lib/identity";
import { ApiError } from "@/lib/sessionsApi";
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

let pluginMetadataRequested = false;
const CONTENT: SkillContent = {
  name: "review",
  description: "Review diffs.",
  content:
    "## Instructions\nRead the diff.\n[guide](./GUIDE.md) [docs](https://example.test/docs)\n![private image](https://example.test/pixel)\n<script>secret()</script>",
  truncated: false,
};
let contentQuery: { data?: SkillContent; error?: unknown; isPending: boolean } = {
  data: CONTENT,
  isPending: false,
};
let contentLookup: [string, string, string] | null = null;
let contentSource: string | undefined;
vi.mock("@/hooks/useSkillContent", () => ({
  useSkillContent: (
    hostId: string,
    harness: string,
    name: string,
    { sourceId }: { sourceId?: string },
  ) => {
    contentLookup = [hostId, harness, name];
    contentSource = sourceId;
    return contentQuery;
  },
}));
let mcpResult: {
  data?: {
    tools: { name: string; description: string | null }[];
    connection: string;
    truncated: boolean;
  };
  error?: unknown;
  isPending: boolean;
} = {
  data: {
    tools: [{ name: "read_docs", description: "Read documentation" }],
    connection: "connected",
    truncated: false,
  },
  isPending: false,
};
let mcpLookups: [string, string, string, string | undefined, boolean][] = [];
let mcpSources: (string | undefined)[] = [];
vi.mock("@/hooks/useMcpServerTools", () => ({
  useMcpServerTools: (
    host: string,
    harness: string,
    server: string,
    plugin: string | undefined,
    { enabled, sourceId }: { enabled: boolean; sourceId?: string },
  ) => {
    mcpLookups.push([host, harness, server, plugin, enabled]);
    if (enabled) mcpSources.push(sourceId);
    return enabled ? mcpResult : { isPending: true };
  },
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

// Claude has two MCP servers (one from the toolkit plugin), a skill, and that
// plugin; the Codex entries must not leak into Claude's tabs.
const INVENTORY: HarnessInventory = {
  status: "ready",
  unavailable: [],
  mcpUnsupported: false,
  isEmpty: false,
  context: {
    credentials: [],
    mcps: [
      { id: "claude:github", name: "github", harness: "claude" },
      {
        id: "claude:plugin:toolkit:linear",
        name: "linear",
        harness: "claude",
        detail: "toolkit plugin",
        plugin: "toolkit",
      },
      { id: "codex:docs", name: "docs", harness: "codex" },
    ],
    skills: [
      { id: "claude:review", name: "review", harness: "claude", description: "Review diffs." },
      { id: "codex:fix", name: "fix", harness: "codex", description: "" },
    ],
    plugins: [
      { id: "claude:toolkit", name: "toolkit", harness: "claude", skills: ["lint", "ship"] },
    ],
  },
};
let inventory: HarnessInventory = INVENTORY;
vi.mock("@/hooks/useHarnessInventory", async (importActual) => ({
  ...(await importActual()),
  useHarnessInventory: (_host: Host, options: { includePluginMetadata: boolean }) => {
    pluginMetadataRequested = options.includePluginMetadata;
    return inventory;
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
          <SettingsHarnessesSection />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

// Radix Tabs activate on focus; jsdom's synthetic click doesn't move focus.
function selectTab(name: string) {
  const tab = screen.getByRole("tab", { name });
  fireEvent.focus(tab);
  fireEvent.click(tab);
}

const card = (harness: string) => screen.getByTestId(`harness-card-${harness}`);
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
  localStorage.removeItem(DEFAULT_AGENT_STORAGE_KEY);
  contentQuery = { data: CONTENT, isPending: false };
  contentLookup = null;
  contentSource = undefined;
  mcpResult = {
    data: {
      tools: [{ name: "read_docs", description: "Read documentation" }],
      connection: "connected",
      truncated: false,
    },
    isPending: false,
  };
  mcpLookups = [];
  mcpSources = [];
  cleanup();
  hosts = [];
  inventory = INVENTORY;
  harnessInstall = true;
  fixDialogProps.mockReset();
  installHarness.mockReset();
  storeCredential.mockReset();
  startupCalls.mockClear();
  startupData = STARTUP;
  startupError = null;
});

describe("Harnesses grid", () => {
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
    expect(screen.getByTestId("harness-host-select")).toHaveTextContent("other");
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
    expect(screen.getByRole("button", { name: "session-host" })).toBeInTheDocument();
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
      expect(screen.getByTestId("harness-no-host")).toHaveTextContent(status);
      expect(startupCalls).not.toHaveBeenCalled();

      await user.click(screen.getByTestId("harness-host-select"));
      await user.click(screen.getByRole("menuitem", { name: ONLINE.name }));
      expect(startupCalls).toHaveBeenCalledWith(ONLINE.host_id, "claude-native");
      expect(screen.getByRole("link", { name: /Harnesses/ })).toHaveAttribute(
        "href",
        `/settings/harnesses?host=${ONLINE.host_id}`,
      );
    },
  );

  it("keeps the explicit grid machine through refresh and restores its harnesses when it returns", async () => {
    const linked = { ...ONLINE, host_id: "linked", name: "Linked laptop" };
    hosts = [ONLINE, linked];
    const client = renderHarnesses(undefined, "?host=linked");
    expect(card("claude-native")).toBeVisible();

    hosts = [ONLINE, { ...linked, status: "offline" }];
    await client.refetchQueries({ queryKey: ["hosts"] });
    expect(await screen.findByTestId("harness-no-host")).toHaveTextContent("offline");
    expect(screen.getByTestId("harness-host-select")).toHaveTextContent(linked.name);
    expect(screen.getByTestId("harness-add")).toBeDisabled();
    expect(screen.queryByTestId("harness-card-claude-native")).toBeNull();

    hosts = [ONLINE, linked];
    await client.refetchQueries({ queryKey: ["hosts"] });
    expect(await screen.findByTestId("harness-card-claude-native")).toBeVisible();
    expect(screen.getByTestId("harness-host-select")).toHaveTextContent(linked.name);
  });

  it("shows configured credentials and offers sign-in for a missing credential in Add", () => {
    hosts = [ONLINE];
    renderHarnesses();

    expect(within(card("claude-native")).getByText("Configured")).toBeTruthy();
    expect(within(card("claude-native")).getByText("· Signed in")).toBeTruthy();
    expect(screen.queryByTestId("harness-action-claude-native")).toBeNull();

    expect(screen.queryByTestId("harness-card-codex-native")).toBeNull();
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

    expect(within(card("claude-native")).getByText("· Signed in")).toBeTruthy();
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

    expect(within(card("claude-native")).getByRole("button", { name: "Update" })).toBeDisabled();
    openAdd();
    expect(option("codex-native")).toHaveTextContent("Not installed");
    expect(screen.queryByTestId("harness-action-codex-native")).toBeNull();
    expect(screen.queryByTestId("harness-settings-codex-native")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-f5112ab13e4a37
  it("shows the no-host notice and disables Add when no host is online", () => {
    hosts = [{ ...ONLINE, status: "offline" }];
    renderHarnesses();

    expect(screen.getByTestId("harness-no-host")).toBeTruthy();
    expect(screen.getByTestId("harness-add")).toBeDisabled();
    // No host → no readiness, so no Set-up affordance on any card.
    expect(screen.queryByTestId("harness-action-codex-native")).toBeNull();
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

  it("shows only ready native and server ACP entries, without managed actions for custom ACP", () => {
    hosts = [
      {
        ...ONLINE,
        configured_harnesses: { ...ONLINE.configured_harnesses, "acp:fixture": true, grok: true },
      },
    ];
    renderHarnesses();
    expect(card("claude-native")).toBeTruthy();
    expect(card("grok")).toHaveTextContent("Grok Build");
    expect(screen.queryByTestId("harness-card-codex-native")).toBeNull();
    expect(card("acp:fixture")).toHaveTextContent("Fixture");
    fireEvent.click(screen.getByTestId("harness-default-acp:fixture"));
    expect(readDefaultAgentId()).toBe("fixture");
    expect(within(card("acp:fixture")).queryByRole("button", { name: "Update" })).toBeNull();
    fireEvent.click(screen.getByTestId("harness-settings-acp:fixture"));
    expect(screen.getByRole("heading", { name: "Fixture" })).toBeVisible();
    expect(screen.getByText(/Update and sign in through/)).toBeVisible();
    expect(startupCalls).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-3b0671e816a0fa
  it("shares the selected default between the star and the selector, with Last used on clear", async () => {
    hosts = [ONLINE];
    localStorage.setItem(DEFAULT_AGENT_STORAGE_KEY, "mine");
    renderHarnesses();
    const selector = screen.getByRole("combobox", { name: "New sessions use" });
    expect(selector).toHaveTextContent("Custom");
    const star = screen.getByRole("button", { name: "Make Claude Code the default" });
    expect(star).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(star);
    expect(star).toHaveAttribute("aria-pressed", "true");
    await userEvent.hover(star);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Last used");
    expect(selector).toHaveTextContent("Claude Code");
    expect(readDefaultAgentId()).toBe("stock");
    fireEvent.click(star);
    expect(selector).toHaveTextContent("Last used");
    expect(readDefaultAgentId()).toBeNull();
  });
});

describe("Harness card navigation", () => {
  const selected = (name: string) =>
    screen.getByRole("tab", { name }).getAttribute("aria-selected");

  // TRIUNE-FULL-AUDIT-796799136d6bb0
  it("opens the details on MCP servers from the card", () => {
    hosts = [ONLINE];
    renderHarnesses();

    fireEvent.click(within(card("claude-native")).getByRole("link", { name: "Claude Code" }));
    expect(selected("MCP servers · 2")).toBe("true");
  });

  // TRIUNE-FULL-AUDIT-c1acc11c124e35
  it("opens the model settings from the card's gear", () => {
    hosts = [ONLINE];
    renderHarnesses();

    fireEvent.click(screen.getByTestId("harness-settings-claude-native"));
    expect(selected("Settings")).toBe("true");
    expect(screen.getByRole("combobox", { name: "Default model" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Accounts" })).toBeNull();
  });

  it("shows accounts in Settings for the selected supported host", async () => {
    hosts = [ONLINE, { ...ONLINE, host_id: "profile-host", harness_accounts: true }];
    harnessInstall = false;
    const fetch = vi.spyOn(identity, "authenticatedFetch").mockImplementation(async (path) => {
      expect(path).toBe("/v1/hosts/profile-host/harnesses/claude-native/accounts");
      return Response.json({
        accounts: [{ id: "0123456789abcdef0123456789abcdef", name: "Fixture profile" }],
      });
    });
    try {
      renderHarnesses("claude-native", "?host=profile-host&tab=settings");
      expect(selected("Settings")).toBe("true");
      const accounts = screen.getByRole("region", { name: "Accounts" });
      expect(await within(accounts).findByText("Fixture profile", { exact: true })).toBeVisible();
      expect(within(accounts).getByText("Default", { exact: true })).toBeVisible();
    } finally {
      fetch.mockRestore();
    }
  });

  // TRIUNE-FULL-AUDIT-e5778a19fcb21d
  it("updates the selected host from a configured card without navigating", async () => {
    hosts = [ONLINE, { ...ONLINE, host_id: "h2", harness_update: true }];
    renderHarnesses(undefined, "?host=h2");
    const update = within(card("claude-native")).getByRole("button", { name: "Update" });
    await userEvent.hover(update);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Update Claude Code on my-laptop");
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
    expect(screen.getByTestId("harness-default-codex-native")).toBeDisabled();
    expect(readDefaultAgentId()).toBe("stock");
  });

  it.each([false, undefined])(
    "opens manual update guidance when update support is %s",
    async (supported) => {
      hosts = [{ ...ONLINE, harness_update: supported }];
      renderHarnesses();
      const update = within(card("claude-native")).getByRole("button", { name: "Update" });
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
  it("shows the header, gateway credential, and catalog tabs for an installed harness", () => {
    hosts = [{ ...ONLINE, gateway_inference: { "claude-native": true } }];
    renderHarnesses("claude-native");

    expect(screen.getByRole("heading", { name: "Claude Code" })).toBeTruthy();
    // Counts and rows cover this harness's family only.
    expect(screen.getByRole("tab", { name: "MCP servers · 2" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Skills · 1" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Plugins · 1" })).toBeTruthy();
    expect(screen.getByTestId("catalog-row-github")).toBeTruthy();
    expect(screen.queryByTestId("catalog-row-docs")).toBeNull();

    // The credential lives under the Settings tab.
    selectTab("Settings");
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

  // TRIUNE-FULL-AUDIT-c211315fb7e16e
  it.skip("keeps tool discovery lazy and shows host-reported details", () => {
    hosts = [ONLINE];
    renderHarnesses("claude-native");

    // Collapsed rows have no tool count or status until probed.
    const linear = screen.getByTestId("catalog-row-linear");
    expect(within(linear).getByText("toolkit plugin")).toBeTruthy();
    expect(linear.tagName).toBe("BUTTON");
    expect(mcpLookups.every((lookup) => !lookup[4])).toBe(true);
    expect(screen.queryByText(/\d+ tools?/)).toBeNull();

    selectTab("Skills · 1");
    const review = screen.getByTestId("catalog-row-review");
    expect(within(review).getByText("Review diffs.")).toBeTruthy();
    expect(review.tagName).toBe("BUTTON");
    expect(contentLookup).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-60f5e7ac9d72b0
  it.skip("shows a plugin's skills and bundled MCP servers", () => {
    hosts = [ONLINE];
    renderHarnesses("claude-native");

    selectTab("Plugins · 1");
    fireEvent.click(screen.getByTestId("catalog-row-toolkit"));

    expect(screen.getByRole("heading", { name: "toolkit" })).toBeTruthy();
    expect(screen.getByText("2 skills · 1 MCP")).toBeTruthy();
    expect(screen.getByText("lint")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Plugins" }));
    expect(screen.getByRole("tab", { name: "Plugins · 1" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  // TRIUNE-FULL-AUDIT-02679b6b9ffd86
  it.skip.each([false, true])("shows the MCP listing error (unsupported: %s)", (mcpUnsupported) => {
    hosts = [ONLINE];
    inventory = { ...INVENTORY, status: "loading" };
    renderHarnesses("claude-native");
    expect(screen.getByText("Loading MCP servers…")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "MCP servers" })).toBeTruthy();
    cleanup();

    inventory = { ...INVENTORY, unavailable: ["mcps"], mcpUnsupported };
    renderHarnesses("claude-native");
    expect(
      screen.getByText(
        mcpUnsupported
          ? "Please update host my-laptop to list MCP servers."
          : "Couldn't load MCP servers from my-laptop.",
      ),
    ).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-85191ef23610ce
  it.skip("says the catalog isn't listed for a ready harness the inventory doesn't cover", () => {
    hosts = [{ ...ONLINE, configured_harnesses: { "pi-native": true } }];
    renderHarnesses("pi-native");

    expect(screen.getByText(/aren't listed for Pi yet/)).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /MCP servers/ })).toBeNull();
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
    expect(screen.getByRole("tab", { name: /MCP servers/ })).toBeTruthy();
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

    selectTab("Settings");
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
      selectTab("Settings");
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
    selectTab("Settings");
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
    selectTab("Settings");
    expect(screen.getByText("Update my-laptop to see environment settings.")).toBeTruthy();
    expect(screen.queryByText("Configured invocation")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-40df8fbc61003b
  it.skip("asks for a host update when an older host reports only the argument count", () => {
    hosts = [ONLINE];
    startupData = { ...STARTUP, args: null, configured_args: null, environment: null };
    renderHarnesses("claude-native");
    selectTab("Settings");
    expect(
      screen.getByText("4 configured arguments. Update my-laptop to view values."),
    ).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-1864a3ebd4d3bf
  it.skip.each([404, 501, 502])("keeps the credential when startup returns %s", (status) => {
    hosts = [ONLINE];
    startupError = new ApiError("unavailable", status, null);
    renderHarnesses("claude-native");
    selectTab("Settings");
    expect(screen.getByText("Signed in")).toBeTruthy();
    expect(screen.queryByText("Startup configuration")).toBeNull();
    if (status === 501)
      expect(screen.getByText("Update my-laptop to see launch settings.")).toBeTruthy();
    if (status === 502)
      expect(screen.getByText("Couldn't load launch settings from my-laptop.")).toBeTruthy();
    if (status === 404) expect(screen.queryByText(/launch settings/)).toBeNull();
  });

  it("uses the host selected on the grid", () => {
    hosts = [ONLINE, { ...ONLINE, host_id: "h2", name: "second-host" }];
    renderHarnesses();
    fireEvent.pointerDown(screen.getByRole("button", { name: "my-laptop" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "second-host" }));
    fireEvent.click(screen.getByTestId("harness-settings-claude-native"));
    expect(startupCalls).toHaveBeenLastCalledWith("h2", "claude-native");
  });
});

// TRIUNE-FULL-AUDIT-91746759f44ef8
it.skip("shows installed plugin metadata and disabled bundled servers", () => {
  hosts = [ONLINE];
  inventory = {
    ...INVENTORY,
    context: {
      ...INVENTORY.context,
      plugins: [
        {
          id: "claude:hooks@market",
          harness: "claude",
          name: "hooks",
          skills: [],
          description: "Hook helpers",
          marketplace: "market",
          version: "1.2.3",
          enabled: false,
          mcp_servers: ["bundled"],
          has_hooks: true,
          has_commands: true,
        },
      ],
    },
  };
  renderHarnesses("claude-native");
  selectTab("Plugins · 1");
  expect(screen.getByTestId("catalog-row-hooks").textContent).toContain("Disabled");
  fireEvent.click(screen.getByTestId("catalog-row-hooks"));
  expect(screen.getByText("Hook helpers")).toBeTruthy();
  expect(screen.getByText(/v1\.2\.3 · market · Disabled/)).toBeTruthy();
  selectTab("MCPs · 1");
  expect(screen.getByTestId("catalog-row-bundled")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Plugins" }));
  expect(screen.getByRole("tab", { name: "Plugins · 1" }).getAttribute("aria-selected")).toBe(
    "true",
  );
});

// TRIUNE-FULL-AUDIT-df0cc2372f8949
it.skip.each(["codex-native", "cursor-native"])(
  "does not request Claude plugin metadata on %s",
  (harness) => {
    hosts = [{ ...ONLINE, configured_harnesses: { [harness]: true } }];
    renderHarnesses(harness);
    expect(pluginMetadataRequested).toBe(false);
  },
);

it("opens skill markdown only on demand and returns to Skills", () => {
  hosts = [ONLINE];
  renderHarnesses("claude-native");
  expect(contentLookup).toBeNull();
  selectTab("Skills · 1");
  fireEvent.click(screen.getByTestId("catalog-row-review"));
  expect(contentLookup).toEqual([ONLINE.host_id, "claude-native", "review"]);
  expect(screen.getByRole("heading", { name: "Instructions" })).toBeTruthy();
  expect(document.querySelector("img")).toBeNull();
  expect(document.querySelector("script")).toBeNull();
  expect(screen.queryByRole("link", { name: "guide" })).toBeNull();
  expect(screen.getByRole("link", { name: "docs" }).getAttribute("href")).toBe(
    "https://example.test/docs",
  );
  fireEvent.click(screen.getByRole("button", { name: "Skills" }));
  expect(screen.getByRole("tab", { name: "Skills · 1" }).getAttribute("aria-selected")).toBe(
    "true",
  );
});

it("opens a namespaced plugin skill and returns to that plugin", () => {
  hosts = [ONLINE];
  contentQuery = { data: { ...CONTENT, truncated: true }, isPending: false };
  renderHarnesses("claude-native");
  selectTab("Plugins · 1");
  fireEvent.click(screen.getByTestId("catalog-row-toolkit"));
  fireEvent.click(screen.getByTestId("catalog-row-lint"));
  expect(contentLookup).toEqual([ONLINE.host_id, "claude-native", "toolkit:lint"]);
  expect(screen.getByText(/Contents truncated/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "toolkit" }));
  expect(screen.getByRole("heading", { name: "toolkit" })).toBeTruthy();
});

// TRIUNE-FULL-AUDIT-855bf808b0e106
it.skip.each([501, 502, 504])("reports skill content failures (%s)", (status) => {
  hosts = [ONLINE];
  contentQuery = { error: new ApiError("private", status, null), isPending: false };
  renderHarnesses("claude-native");
  selectTab("Skills · 1");
  fireEvent.click(screen.getByTestId("catalog-row-review"));
  expect(
    screen.getByText(
      status === 501 ? "Update my-laptop to see skill contents." : "Couldn't load skill contents.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText("private")).toBeNull();
});

// TRIUNE-FULL-AUDIT-cefc2f741f28b8
it.skip("disables plain and plugin skill links after an old-server 404", () => {
  hosts = [ONLINE];
  contentQuery = { error: new ApiError("404", 404, null), isPending: false };
  renderHarnesses("claude-native");
  selectTab("Skills · 1");
  fireEvent.click(screen.getByTestId("catalog-row-review"));
  expect(screen.getByTestId("catalog-row-review").tagName).not.toBe("BUTTON");
  expect(screen.queryByText("Couldn't load skill contents.")).toBeNull();
  selectTab("Plugins · 1");
  fireEvent.click(screen.getByTestId("catalog-row-toolkit"));
  expect(screen.getByTestId("catalog-row-lint").tagName).not.toBe("BUTTON");
});

it.each([false, true])("opens installed plugin skill IDs when enabled=%s", (enabled) => {
  hosts = [ONLINE];
  inventory = {
    ...INVENTORY,
    context: {
      ...INVENTORY.context,
      plugins: ["first", "second"].map((marketplace) => ({
        id: marketplace,
        name: "toolkit",
        harness: "claude",
        marketplace,
        enabled,
        skills: ["lint"],
        skill_entries: [{ id: `${marketplace}-skill`, name: "lint" }],
      })),
    },
  };
  renderHarnesses("claude-native");
  selectTab("Plugins · 2");
  fireEvent.click(screen.getAllByTestId("catalog-row-toolkit")[1]);
  fireEvent.click(screen.getByTestId("catalog-row-lint"));
  expect(contentSource).toBe("second-skill");
  expect(contentLookup).toEqual([ONLINE.host_id, "claude-native", "toolkit:lint"]);
  expect(screen.getByRole("heading", { name: "Instructions" })).toBeTruthy();
});

// TRIUNE-FULL-AUDIT-928fb906fe0cd5
it.skip("requests a host update instead of guessing installed skill identity", () => {
  hosts = [ONLINE];
  inventory = {
    ...INVENTORY,
    context: {
      ...INVENTORY.context,
      plugins: [
        {
          ...INVENTORY.context.plugins[0],
          marketplace: "market",
          enabled: true,
        },
      ],
    },
  };
  renderHarnesses("claude-native");
  selectTab("Plugins · 1");
  fireEvent.click(screen.getByTestId("catalog-row-toolkit"));
  expect(screen.getByText("Update my-laptop to read installed plugin skills.")).toBeTruthy();
  expect(screen.getByTestId("catalog-row-lint").tagName).not.toBe("BUTTON");
  expect(contentLookup).toBeNull();
});

it("probes only the expanded server, showing its tools, count and status", () => {
  hosts = [ONLINE];
  renderHarnesses("claude-native");
  expect(mcpLookups.every((lookup) => !lookup[4])).toBe(true);
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.click(screen.getByTestId("catalog-row-linear"));
  expect(mcpLookups).toContainEqual([ONLINE.host_id, "claude", "linear", "toolkit", true]);
  expect(mcpLookups.some((lookup) => lookup[2] === "github" && lookup[4])).toBe(false);
  expect(screen.getByText("read_docs")).toBeTruthy();
  const toolDetails = screen.getByText("Read documentation").closest("details")!;
  expect(toolDetails.open).toBe(false);
  fireEvent.click(screen.getByText("read_docs"));
  expect(toolDetails.open).toBe(true);
  expect(screen.getByText("· 1 tool")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Connected");
  expect(screen.getByRole("status").firstElementChild).toHaveClass("bg-success");
  expect(screen.queryByText(/Tools reported when probed/)).toBeNull();
  fireEvent.click(screen.getByTestId("catalog-row-linear"));
  expect(screen.queryByText("read_docs")).toBeNull();
});

it("uses the same lazy tools accordion on plugin pages", () => {
  hosts = [ONLINE];
  renderHarnesses("claude-native");
  selectTab("Plugins · 1");
  fireEvent.click(screen.getByTestId("catalog-row-toolkit"));
  selectTab("MCPs · 1");
  expect(mcpLookups.every((lookup) => !lookup[4])).toBe(true);
  fireEvent.click(screen.getByTestId("catalog-row-linear"));
  expect(screen.getByText("read_docs")).toBeTruthy();
  expect(mcpLookups).toContainEqual([ONLINE.host_id, "claude", "linear", "toolkit", true]);
});

// TRIUNE-FULL-AUDIT-a9899ea656f274
it.skip.each([
  [501, "Update my-laptop to list tools."],
  [502, "Couldn't reach github."],
  [503, "Host is busy probing other MCP servers. Collapse and reopen to retry."],
  [504, "Couldn't reach github."],
])("shows the MCP error for %s", (status, message) => {
  hosts = [ONLINE];
  mcpResult = { error: new ApiError("private", status, null), isPending: false };
  renderHarnesses("claude-native");
  fireEvent.click(screen.getByTestId("catalog-row-github"));
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.queryByText("private")).toBeNull();
});

// TRIUNE-FULL-AUDIT-f258e6a7117832
it.skip("hides MCP expansion on old-server 404", () => {
  hosts = [ONLINE];
  mcpResult = { error: new ApiError("404", 404, null), isPending: false };
  renderHarnesses("claude-native");
  fireEvent.click(screen.getByTestId("catalog-row-github"));
  expect(screen.getByTestId("catalog-row-github").tagName).not.toBe("BUTTON");
  expect(screen.getByTestId("catalog-row-linear").tagName).not.toBe("BUTTON");
  expect(screen.queryByText("Couldn't reach github.")).toBeNull();
});

// TRIUNE-FULL-AUDIT-ec53ec78312d5b
it.skip.each([
  [
    "needs_auth",
    "Needs auth",
    "bg-warning",
    "Authentication required. Harness sign-in credentials cannot be reused for this probe.",
  ],
  ["timeout", "Failed to connect", "bg-destructive", "MCP probe timed out."],
  ["unreachable", "Failed to connect", "bg-destructive", "Couldn't reach this MCP server."],
  [
    "unsupported",
    "Failed to connect",
    "bg-destructive",
    "This MCP configuration cannot be probed from the host.",
  ],
])("reports probe status %s without a tool count", (connection, statusLabel, color, detail) => {
  hosts = [ONLINE];
  mcpResult = { data: { tools: [], connection, truncated: false }, isPending: false };
  renderHarnesses("claude-native");
  fireEvent.click(screen.getByTestId("catalog-row-github"));
  const status = screen.getByRole("status");
  expect(status.textContent).toBe(statusLabel);
  expect(status.firstElementChild).toHaveClass(color);
  expect(screen.getByText(detail)).toBeTruthy();
  expect(screen.queryByText(/· 0 tools/)).toBeNull();
});

// TRIUNE-FULL-AUDIT-136596dff3566c
it.skip.each([false, true])("uses installed MCP identity and honors enabled=%s", (enabled) => {
  hosts = [ONLINE];
  inventory = {
    ...INVENTORY,
    context: {
      ...INVENTORY.context,
      plugins: ["first", "second"].map((marketplace) => ({
        id: marketplace,
        name: "toolkit",
        harness: "claude",
        marketplace,
        enabled,
        skills: [],
        mcp_servers: ["docs"],
        mcp_entries: [{ id: `${marketplace}-mcp`, name: "docs" }],
      })),
    },
  };
  renderHarnesses("claude-native");
  selectTab("Plugins · 2");
  fireEvent.click(screen.getAllByTestId("catalog-row-toolkit")[1]);
  selectTab("MCPs · 1");
  const row = screen.getByTestId("catalog-row-docs");
  fireEvent.click(row);
  if (enabled) {
    expect(mcpSources).toContain("second-mcp");
    expect(mcpSources).not.toContain("first-mcp");
    expect(screen.getByText("read_docs")).toBeTruthy();
  } else {
    expect(row.tagName).not.toBe("BUTTON");
    expect(screen.getByText(/This plugin is disabled/)).toBeTruthy();
    expect(mcpSources).toEqual([]);
    expect(mcpLookups.every((lookup) => !lookup[4])).toBe(true);
  }
});

// TRIUNE-FULL-AUDIT-b004c1ee8bd9c8
it.skip("requests a host update instead of guessing installed MCP identity", () => {
  hosts = [ONLINE];
  inventory = {
    ...INVENTORY,
    context: {
      ...INVENTORY.context,
      plugins: [
        {
          ...INVENTORY.context.plugins[0],
          marketplace: "market",
          enabled: true,
          mcp_servers: ["docs"],
        },
      ],
    },
  };
  renderHarnesses("claude-native");
  selectTab("Plugins · 1");
  fireEvent.click(screen.getByTestId("catalog-row-toolkit"));
  selectTab("MCPs · 1");
  expect(screen.getByText("Update my-laptop to inspect installed plugin MCP tools.")).toBeTruthy();
  expect(screen.getByTestId("catalog-row-docs").tagName).not.toBe("BUTTON");
  expect(mcpSources).toEqual([]);
});
