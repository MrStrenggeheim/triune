// Modified for Triune.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/sessionsApi";
import type { Host } from "@/hooks/useHosts";
import { HarnessCatalog } from "./HarnessCatalog";
import type { SkillContent } from "@/hooks/useSkillContent";
import type { HarnessInventory } from "@/hooks/useHarnessInventory";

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
const inventories = new Map<string, HarnessInventory>();
const queriedHosts = new Set<string>();
vi.mock("@/hooks/useHarnessInventory", async (importActual) => ({
  ...(await importActual()),
  useHarnessInventory: (host: Host, options: { includePluginMetadata: boolean }) => {
    queriedHosts.add(host.host_id);
    pluginMetadataRequested = options.includePluginMetadata;
    return inventories.get(host.host_id) ?? inventory;
  },
}));
function selectTab(name: string) {
  const tab = screen.getByRole("tab", { name });
  fireEvent.focus(tab);
  fireEvent.click(tab);
}
const ONLINE: Host = {
  host_id: "h1",
  name: "my-laptop",
  owner: "me",
  status: "online",
  configured_harnesses: { "claude-native": true, "codex-native": "needs-auth" },
};
let hosts: Host[] = [];
vi.mock("@/hooks/useHosts", () => ({ useHosts: () => ({ data: hosts }) }));
afterEach(() => {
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
  inventories.clear();
  queriedHosts.clear();
});
function catalogElement(kind: "plugins" | "skills" | "mcps", search = "?harness=claude-native") {
  return (
    <MemoryRouter
      initialEntries={["/settings/" + (kind === "mcps" ? "connectors" : kind) + search]}
    >
      <TooltipProvider>
        <HarnessCatalog kind={kind} />
      </TooltipProvider>
    </MemoryRouter>
  );
}

function renderCatalog(...args: Parameters<typeof catalogElement>) {
  return render(catalogElement(...args));
}

it.each(["skills", "plugins"] as const)("opens %s across machines and isolates details", (kind) => {
  hosts = [
    ONLINE,
    { ...ONLINE, host_id: "h2", name: "Lab" },
    { ...ONLINE, host_id: "h3", name: "Away", status: "offline" },
    { ...ONLINE, host_id: "h4", name: "Empty", configured_harnesses: {} },
  ];
  renderCatalog(kind, "");
  expect(queriedHosts).toEqual(new Set(["h1", "h2"]));
  expect(screen.getByText("Away is offline.")).toBeTruthy();
  expect(screen.getByText("No supported harnesses on Empty.")).toBeTruthy();
  expect(screen.getByTestId("catalog-filters")).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByTestId("catalog-host")).toBeNull();
  const row = kind === "skills" ? "catalog-row-review" : "catalog-row-toolkit";
  expect(screen.getAllByTestId(row)).toHaveLength(2);
  fireEvent.click(within(screen.getByRole("region", { name: "Lab" })).getByTestId(row));
  expect(screen.queryByTestId(row)).toBeNull();
  if (kind === "plugins") fireEvent.click(screen.getByTestId("catalog-row-lint"));
  expect(contentLookup).toEqual([
    "h2",
    "claude-native",
    kind === "skills" ? "review" : "toolkit:lint",
  ]);
  expect(mcpLookups).toEqual([]);
  if (kind === "plugins") fireEvent.click(screen.getByRole("button", { name: "toolkit" }));
  fireEvent.click(screen.getByRole("button", { name: kind === "skills" ? "Skills" : "Plugins" }));
  expect(screen.getAllByTestId(row)).toHaveLength(2);
});

it("distinguishes same-name machines in headings and filters before opening a skill", async () => {
  const user = userEvent.setup();
  hosts = ["shared1-long", "shared2-long"].map((host_id) => ({ ...ONLINE, name: "Lab", host_id }));
  renderCatalog("skills", "");
  const first = "Lab · shared1";
  const second = "Lab · shared2";
  for (const name of [first, second]) {
    const machine = within(screen.getByRole("region", { name }));
    expect(machine.getByRole("heading", { name })).toBeTruthy();
    expect(machine.getByTestId("catalog-row-review")).toBeTruthy();
  }
  await user.click(screen.getByTestId("catalog-filters"));
  await user.click(screen.getByTestId("catalog-host"));
  expect(screen.getByRole("menuitemradio", { name: first })).toBeTruthy();
  await user.click(screen.getByRole("menuitemradio", { name: second }));
  expect(screen.queryByRole("heading", { name: first })).toBeNull();
  expect(screen.getByRole("heading", { name: second })).toBeTruthy();
  expect(screen.getByTestId("catalog-host")).toHaveTextContent(second);
  await user.click(screen.getByTestId("catalog-row-review"));
  expect(contentLookup).toEqual(["shared2-long", "claude-native", "review"]);
});

it("keeps successful sources visible alongside failed and empty inventories", () => {
  hosts = [
    ONLINE,
    { ...ONLINE, host_id: "h2", name: "Lab" },
    { ...ONLINE, host_id: "h3", name: "Desk" },
  ];
  const empty = { ...INVENTORY, context: { ...INVENTORY.context, skills: [] } };
  inventories.set("h2", { ...empty, unavailable: ["skills"] });
  inventories.set("h3", empty);
  renderCatalog("skills", "");
  expect(screen.getByTestId("catalog-row-review")).toBeTruthy();
  expect(screen.getByText("Couldn't load skills from Lab.")).toBeTruthy();
  expect(screen.getByText("No skills found on Desk.")).toBeTruthy();
});

it("keeps duplicate names separate and targets the selected source on the linked machine", async () => {
  const user = userEvent.setup();
  hosts = [ONLINE, { ...ONLINE, host_id: "h 2", name: "Lab" }];
  inventory = {
    ...INVENTORY,
    context: {
      ...INVENTORY.context,
      skills: [
        INVENTORY.context.skills[0],
        { id: "codex:review", name: "review", harness: "codex" },
      ],
    },
  };
  renderCatalog("skills", "?host=h%202");
  expect(queriedHosts).toEqual(new Set(["h 2"]));
  expect(screen.getAllByTestId("catalog-row-review")).toHaveLength(2);
  await user.click(
    within(screen.getByTestId("catalog-source-codex")).getByTestId("catalog-row-review"),
  );
  expect(contentLookup).toEqual(["h 2", "codex-native", "review"]);
  await user.click(screen.getByRole("button", { name: "Skills" }));
  await user.click(screen.getByTestId("catalog-filters"));
  await user.click(screen.getByTestId("catalog-harness"));
  await user.click(screen.getByRole("menuitemradio", { name: "Codex" }));
  expect(screen.queryByTestId("catalog-source-claude")).toBeNull();
  await user.click(screen.getByTestId("catalog-host"));
  await user.click(screen.getByRole("menuitemradio", { name: ONLINE.name }));
  expect(screen.getByTestId("catalog-filters")).toHaveTextContent("Filters (2)");
  expect(screen.queryByTestId("catalog-source-claude")).toBeNull();
  await user.click(screen.getByTestId("catalog-harness"));
  await user.click(screen.getByRole("menuitemradio", { name: "All harnesses" }));
  expect(screen.getAllByTestId("catalog-row-review")).toHaveLength(2);
  await user.click(
    within(screen.getByTestId("catalog-source-claude")).getByTestId("catalog-row-review"),
  );
  expect(contentLookup).toEqual(["h1", "claude-native", "review"]);
  await user.click(screen.getByRole("button", { name: "Skills" }));
  await user.click(screen.getByTestId("catalog-host"));
  await user.click(screen.getByRole("menuitemradio", { name: "All machines" }));
  expect(screen.getAllByTestId("catalog-row-review")).toHaveLength(4);
  expect(screen.getByTestId("catalog-filters")).toHaveTextContent("Filters (0)");
});
it("closes access to an open plugin skill if its source disappears during refresh", () => {
  hosts = [ONLINE, { ...ONLINE, host_id: "h2", name: "Lab" }];
  const { rerender } = renderCatalog("plugins", "");
  fireEvent.click(
    within(screen.getByRole("region", { name: "Lab" })).getByTestId("catalog-row-toolkit"),
  );
  fireEvent.click(screen.getByTestId("catalog-row-lint"));
  expect(contentLookup).toEqual(["h2", "claude-native", "toolkit:lint"]);
  contentLookup = null;
  inventories.set("h2", {
    ...INVENTORY,
    unavailable: ["plugins"],
    context: { ...INVENTORY.context, plugins: [] },
  });
  rerender(catalogElement("plugins", ""));
  expect(contentLookup).toBeNull();
  expect(screen.queryByRole("heading", { name: "Instructions" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Plugins" }));
  expect(screen.getAllByTestId("catalog-row-toolkit")).toHaveLength(1);
  expect(screen.getByText("Couldn't load plugins from Lab.")).toBeTruthy();
});

it.each(["?host=missing", "?host=h2", "?harness=cursor-native"])(
  "keeps explicit Skills links scoped without querying a substitute for %s",
  (search) => {
    hosts = [ONLINE, { ...ONLINE, host_id: "h2", status: "offline" }];
    renderCatalog("skills", search);
    expect(queriedHosts.size).toBe(0);
    expect(screen.queryByTestId("catalog-row-review")).toBeNull();
  },
);
it.each(["?host=missing", "?host=h2", "?harness=cursor-native"])(
  "does not substitute another source for %s",
  (search) => {
    hosts = [ONLINE, { ...ONLINE, host_id: "h2", status: "offline" }];
    renderCatalog("mcps", search);
    expect(screen.queryByTestId("catalog-row-github")).toBeNull();
    expect(mcpLookups).toEqual([]);
  },
);
it("shows installed plugin metadata and disabled bundled servers", () => {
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
  renderCatalog("plugins");
  expect(screen.getByTestId("catalog-row-hooks").textContent).toContain("Disabled");
  fireEvent.click(screen.getByTestId("catalog-row-hooks"));
  expect(screen.getByText("Hook helpers")).toBeTruthy();
  expect(screen.getByText(/v1\.2\.3 · market · Disabled/)).toBeTruthy();
  selectTab("MCPs · 1");
  expect(screen.getByTestId("catalog-row-bundled")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Plugins" }));
  expect(screen.getByTestId("catalog-row-hooks")).toBeTruthy();
});

it.each(["codex-native", "cursor-native"])(
  "does not request Claude plugin metadata on %s",
  (harness) => {
    hosts = [{ ...ONLINE, configured_harnesses: { [harness]: true } }];
    renderCatalog("plugins", "?harness=" + harness);
    expect(pluginMetadataRequested).toBe(false);
  },
);

it("opens skill markdown only on demand and returns to Skills", () => {
  hosts = [ONLINE];
  renderCatalog("skills");
  expect(contentLookup).toBeNull();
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
  expect(screen.getByTestId("catalog-row-review")).toBeTruthy();
});

it("opens a namespaced plugin skill and returns to that plugin", () => {
  hosts = [ONLINE];
  contentQuery = { data: { ...CONTENT, truncated: true }, isPending: false };
  renderCatalog("plugins");
  fireEvent.click(screen.getByTestId("catalog-row-toolkit"));
  fireEvent.click(screen.getByTestId("catalog-row-lint"));
  expect(contentLookup).toEqual([ONLINE.host_id, "claude-native", "toolkit:lint"]);
  expect(screen.getByText(/Contents truncated/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "toolkit" }));
  expect(screen.getByRole("heading", { name: "toolkit" })).toBeTruthy();
});

it.each([501, 502, 504])("reports skill content failures (%s)", (status) => {
  hosts = [ONLINE];
  contentQuery = { error: new ApiError("private", status, null), isPending: false };
  renderCatalog("skills");
  fireEvent.click(screen.getByTestId("catalog-row-review"));
  expect(
    screen.getByText(
      status === 501 ? "Update my-laptop to see skill contents." : "Couldn't load skill contents.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText("private")).toBeNull();
});

it("disables plain skill links after an old-server 404", () => {
  hosts = [ONLINE];
  contentQuery = { error: new ApiError("404", 404, null), isPending: false };
  renderCatalog("skills");
  fireEvent.click(screen.getByTestId("catalog-row-review"));
  expect(screen.getByTestId("catalog-row-review").tagName).not.toBe("BUTTON");
  expect(screen.queryByText("Couldn't load skill contents.")).toBeNull();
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
  renderCatalog("plugins");
  fireEvent.click(screen.getAllByTestId("catalog-row-toolkit")[1]);
  fireEvent.click(screen.getByTestId("catalog-row-lint"));
  expect(contentSource).toBe("second-skill");
  expect(contentLookup).toEqual([ONLINE.host_id, "claude-native", "toolkit:lint"]);
  expect(screen.getByRole("heading", { name: "Instructions" })).toBeTruthy();
});

it("requests a host update instead of guessing installed skill identity", () => {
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
  renderCatalog("plugins");
  fireEvent.click(screen.getByTestId("catalog-row-toolkit"));
  expect(screen.getByText("Update my-laptop to read installed plugin skills.")).toBeTruthy();
  expect(screen.getByTestId("catalog-row-lint").tagName).not.toBe("BUTTON");
  expect(contentLookup).toBeNull();
});

it("hides stale servers after the host denies inventory access", () => {
  hosts = [ONLINE];
  inventory = { ...INVENTORY, unavailable: ["mcps"] };
  renderCatalog("mcps");
  expect(screen.queryByTestId("catalog-row-github")).toBeNull();
  expect(mcpLookups).toEqual([]);
  expect(screen.getByText(/Couldn't load MCP servers/)).toBeTruthy();
});

it("probes only the expanded server, showing its tools, count and status", () => {
  hosts = [ONLINE];
  renderCatalog("mcps");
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
  renderCatalog("plugins");
  fireEvent.click(screen.getByTestId("catalog-row-toolkit"));
  selectTab("MCPs · 1");
  expect(mcpLookups.every((lookup) => !lookup[4])).toBe(true);
  fireEvent.click(screen.getByTestId("catalog-row-linear"));
  expect(screen.getByText("read_docs")).toBeTruthy();
  expect(mcpLookups).toContainEqual([ONLINE.host_id, "claude", "linear", "toolkit", true]);
});

it.each([
  [501, "Update my-laptop to list tools."],
  [502, "Couldn't reach github."],
  [503, "Host is busy probing other MCP servers. Collapse and reopen to retry."],
  [504, "Couldn't reach github."],
])("shows the MCP error for %s", (status, message) => {
  hosts = [ONLINE];
  mcpResult = { error: new ApiError("private", status, null), isPending: false };
  renderCatalog("mcps");
  fireEvent.click(screen.getByTestId("catalog-row-github"));
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.queryByText("private")).toBeNull();
});

it("hides MCP expansion on old-server 404", () => {
  hosts = [ONLINE];
  mcpResult = { error: new ApiError("404", 404, null), isPending: false };
  renderCatalog("mcps");
  fireEvent.click(screen.getByTestId("catalog-row-github"));
  expect(screen.getByTestId("catalog-row-github").tagName).not.toBe("BUTTON");
  expect(screen.getByTestId("catalog-row-linear").tagName).not.toBe("BUTTON");
  expect(screen.queryByText("Couldn't reach github.")).toBeNull();
});

it.each([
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
  renderCatalog("mcps");
  fireEvent.click(screen.getByTestId("catalog-row-github"));
  const status = screen.getByRole("status");
  expect(status.textContent).toBe(statusLabel);
  expect(status.firstElementChild).toHaveClass(color);
  expect(screen.getByText(detail)).toBeTruthy();
  expect(screen.queryByText(/· 0 tools/)).toBeNull();
});

it.each([false, true])("uses installed MCP identity and honors enabled=%s", (enabled) => {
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
  renderCatalog("plugins");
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

it("requests a host update instead of guessing installed MCP identity", () => {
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
  renderCatalog("plugins");
  fireEvent.click(screen.getByTestId("catalog-row-toolkit"));
  selectTab("MCPs · 1");
  expect(screen.getByText("Update my-laptop to inspect installed plugin MCP tools.")).toBeTruthy();
  expect(screen.getByTestId("catalog-row-docs").tagName).not.toBe("BUTTON");
  expect(mcpSources).toEqual([]);
});
