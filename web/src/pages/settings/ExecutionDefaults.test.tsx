// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExecutionDefaultsFields } from "@/components/ExecutionDefaultsFields";
import type { ExecutionDefaults } from "@/hooks/useExecutionDefaults";
import { useHosts } from "@/hooks/useHosts";
import type { AgentConfig } from "@/lib/agentsApi";
import { readDefaultAgentId, writeDefaultAgentId } from "@/lib/defaultAgentPreferences";
import { authenticatedFetch } from "@/lib/identity";
import { testAgent } from "@/test/agentFixtures";
import { AgentExecutionDefaults } from "./AgentExecutionDefaults";
import { NewChatDefaults } from "./NewChatDefaults";

vi.mock("@/lib/identity", () => ({
  authenticatedFetch: vi.fn(),
  getCurrentUserId: () => "owner",
  resolveIdentity: async () => "owner",
  subscribeIdentity: () => () => {},
}));
vi.mock("@/hooks/useAvailableAgents", () => ({
  useAvailableAgents: () => ({
    data: [
      testAgent("claude", "claude-native-ui", {
        display_name: "Claude Code",
        harness: "claude-native",
      }),
      testAgent("codex", "codex-native-ui", { display_name: "Codex", harness: "codex-native" }),
    ],
  }),
}));
vi.mock("@/hooks/useHosts", () => ({
  useHosts: () => ({
    data: [
      {
        host_id: "h1",
        name: "Laptop",
        owner: "owner",
        status: "online",
        harness_accounts: true,
        configured_harnesses: { "claude-native": true, "codex-native": "binary-missing" },
      },
    ],
  }),
  useHostModelOptions: () => ({
    data: [
      { id: "opus", displayName: "Opus" },
      { id: "sonnet", displayName: "Sonnet" },
    ],
  }),
}));

let stored: ExecutionDefaults;
let saves: Record<string, unknown>[];
/** The server knows about stricter settings that this page has not loaded. */
let changedElsewhere: boolean;

beforeEach(() => {
  stored = { new_chats: {}, agents: {} };
  saves = [];
  changedElsewhere = false;
  vi.mocked(authenticatedFetch).mockImplementation(async (path, init) => {
    if (path === "/v1/harness-identities")
      return Response.json({
        identities: [
          {
            id: "team",
            name: "Team",
            harness: "claude-native",
            preferred: false,
            profiles: [{ host_id: "h1", account_id: "p1" }],
          },
          {
            id: "lab",
            name: "Lab",
            harness: "codex-native",
            preferred: true,
            profiles: [{ host_id: "h2", account_id: "p2" }],
          },
        ],
      });
    if (String(path).endsWith("/claude-native/accounts"))
      return Response.json({ accounts: [{ id: "p1", name: "Local", signed_in: true }] });
    if (String(path).endsWith("/accounts")) return Response.json({ accounts: [] });
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      saves.push(body);
      if (changedElsewhere && !body.confirm_broader_permissions)
        return Response.json(
          { error: { code: "permission_confirmation_required", message: "Confirm it." } },
          { status: 409 },
        );
      if (body.agent_id) stored.agents[body.agent_id] = body.defaults;
      else stored.new_chats = body.defaults;
    }
    return Response.json(stored);
  });
});
afterEach(cleanup);

function mount(ui: ReactNode) {
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
}

async function openPicker() {
  fireEvent.pointerDown(await screen.findByTestId("execution-defaults-trigger"), { button: 0 });
}

const lastUsed = { last_used: true };

it("saves an account for new chats by its identity and returns to Last used", async () => {
  mount(<NewChatDefaults />);
  await openPicker();
  expect(screen.getByTestId("execution-defaults-account-source")).toHaveTextContent("Last used");
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Team" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]!.defaults).toMatchObject({ harness: "claude-native", account: "team" });

  await waitFor(() =>
    expect(screen.getByTestId("execution-defaults-trigger")).toHaveTextContent("Team"),
  );
  await openPickerIfClosed();
  fireEvent.click(screen.getByTestId("execution-defaults-account-source"));
  await waitFor(() => expect(saves).toHaveLength(2));
  expect(saves[1]!.defaults).toEqual({ harness: lastUsed, account: lastUsed });
});

async function openPickerIfClosed() {
  if (!screen.queryByRole("menu")) await openPicker();
}

it("names the older browser default that still applies until Last used replaces it", async () => {
  writeDefaultAgentId("codex");
  mount(<NewChatDefaults />);
  const note = await screen.findByText(/This browser still starts new chats with Codex/);
  fireEvent.click(within(note).getByRole("button", { name: "Use last used" }));
  expect(note).not.toBeInTheDocument();
  expect(readDefaultAgentId()).toBeNull();
  expect(saves).toEqual([]);
});

it("asks before every new chat gets broader permissions", async () => {
  stored.new_chats = { harness: "claude-native" };
  mount(<NewChatDefaults />);
  await openPicker();
  fireEvent.pointerDown(screen.getByTestId("execution-defaults-permission-chip"), { button: 0 });
  fireEvent.click(
    await screen.findByTestId("execution-defaults-permission-option-bypassPermissions"),
  );
  const allow = await screen.findByRole("button", { name: "Allow and save", hidden: true });
  expect(saves).toHaveLength(0);
  fireEvent.click(allow);
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]).toMatchObject({
    defaults: { harness: "claude-native", approval: "bypassPermissions" },
    confirm_broader_permissions: true,
  });
});

it.each(["Every new chat", "Reviewer"])(
  "asks about %s when only the server knows that permissions get broader",
  async (target) => {
    changedElsewhere = true;
    const everyChat = target === "Every new chat";
    const agent = { id: "a1", name: "Reviewer", harness: "claude-native" } as AgentConfig;
    mount(everyChat ? <NewChatDefaults /> : <AgentExecutionDefaults agent={agent} />);
    if (!everyChat) fireEvent.click(screen.getByRole("button", { name: "My execution defaults" }));
    await openPicker();
    if (everyChat) fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Team" }));
    else {
      fireEvent.click(document.querySelector('[data-model-id="opus"]')!);
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      fireEvent.click(await screen.findByRole("button", { name: "Save defaults" }));
    }
    const allow = await screen.findByRole("button", { name: "Allow and save", hidden: true });
    expect(screen.getByText(new RegExp(`^${target} will use`))).toBeInTheDocument();
    expect(screen.queryByText("Confirm it.")).toBeNull();
    fireEvent.click(allow);
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(saves[0]).not.toHaveProperty("confirm_broader_permissions");
    expect(saves[1]).toEqual({ ...saves[0], confirm_broader_permissions: true });
  },
);

it("lists an account that only another machine can run", async () => {
  mount(<NewChatDefaults />);
  await openPicker();
  const lab = await screen.findByRole("menuitemcheckbox", { name: /^Lab/ });
  expect(lab).toHaveTextContent("Not set up on Laptop");
  expect(lab).not.toHaveAttribute("aria-disabled", "true");
  expect(screen.queryByRole("menuitemcheckbox", { name: /Codex machine login/ })).toBeNull();
});

it("shows an agent with the harness and account it is set to use", async () => {
  const pick = vi.fn();
  function Fields() {
    return (
      <ExecutionDefaultsFields
        host={useHosts().data![0]}
        agents={[
          testAgent("claude", "claude-native-ui", { harness: "claude-native" }),
          testAgent("codex", "codex-native-ui", { harness: "codex-native" }),
          testAgent("a1", "reviewer", { display_name: "Reviewer", harness: "claude-sdk" }),
        ]}
        agentId="claude"
        agentDefaults={{ a1: { harness: "codex-native", account: "lab" } }}
        value={{}}
        onChange={vi.fn()}
        onAgentChange={pick}
      />
    );
  }
  mount(<Fields />);
  await openPicker();
  const reviewer = await screen.findByRole("menuitemcheckbox", { name: /^Reviewer/ });
  await waitFor(() => expect(reviewer).toHaveTextContent("Lab · Account not linked here"));
  expect(reviewer.querySelector('[data-harness-icon="codex"]')).not.toBeNull();
  // Another machine can run it, so the row stays available.
  fireEvent.click(reviewer);
  expect(pick).toHaveBeenCalledWith("a1", {});
});

it("saves an agent's personal defaults only for the changed fields", async () => {
  const agent = { id: "a1", name: "Reviewer", harness: "claude-native", model: "sonnet" };
  mount(<AgentExecutionDefaults agent={agent as AgentConfig} />);
  fireEvent.click(screen.getByRole("button", { name: "My execution defaults" }));
  await openPicker();
  expect(screen.getByTestId("execution-defaults-model-source")).toHaveTextContent(
    "Inherit (Sonnet)",
  );
  fireEvent.click(document.querySelector('[data-model-id="opus"]')!);
  fireEvent.click(document.querySelector('[data-effort-level="high"]')!);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(saves).toHaveLength(0);
  fireEvent.click(await screen.findByRole("button", { name: "Save defaults" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]).toEqual({ agent_id: "a1", defaults: { model: "opus", effort: "high" } });
});
