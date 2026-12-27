// Modified for Triune.
import { testAgent } from "@/test/agentFixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
// Tests for the manual create dialog: submit stays disabled until the required
// fields are filled, the workspace-without-host pairing rule surfaces inline,
// and a valid submit calls the create mutation with the RRULE built from the
// schedule fields (host/workspace omitted when unset).
//
// The agent/host hooks and the create mutation are mocked; WorkspacePicker is
// stubbed (its filesystem browsing is out of scope here).

import type * as ExecutionDefaultsModule from "@/hooks/useExecutionDefaults";
import type * as HarnessIdentitiesModule from "@/hooks/useHarnessIdentities";
import type * as ScheduledTasksApiModule from "@/lib/scheduledTasksApi";

import {
  cleanup,
  fireEvent,
  render as renderUi,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  CreateScheduledTaskDialog,
  isInsidePopper,
  shouldGuardDialogDismiss,
} from "./CreateScheduledTaskDialog";
import * as agentsHook from "@/hooks/useAvailableAgents";
import * as hostsHook from "@/hooks/useHosts";
import * as scheduledHooks from "@/hooks/useScheduledTasks";
import type { AvailableAgent } from "@/hooks/useAvailableAgents";
import { ScheduledTaskApiError } from "@/lib/scheduledTasksApi";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { SERVER_INFO_OFFLINE_FALLBACK } from "@/lib/bootCapabilities";

vi.mock("@/hooks/useAvailableAgents", () => ({ useAvailableAgents: vi.fn() }));
vi.mock("@/lib/projectsApi", () => ({
  listProjects: async () => [
    {
      id: "p1",
      name: "One",
      config: { agent_id: "ag_claude_native", host_id: "host_1", workspace: "/one" },
    },
    { id: "p2", name: "Two", config: { agent_id: "ag_1", host_id: "host_1", workspace: "/two" } },
  ],
}));
// Without a host catalog the picker lists the static Claude aliases.
vi.mock("@/hooks/useHosts", () => ({
  useHosts: vi.fn(),
  useHostModelOptions: vi.fn(() => ({ data: undefined })),
}));
vi.mock("@/hooks/useScheduledTasks", () => ({
  useCreateScheduledTask: vi.fn(),
  useUpdateScheduledTask: vi.fn(),
  useScheduledTaskRuns: vi.fn(() => ({ data: undefined })),
}));
vi.mock("@/lib/agentLabels", () => ({ useBrainHarnessLabels: () => ({}) }));
vi.mock("@/shell/WorkspacePicker", () => ({
  isNavigablePath: (path: string) => path.startsWith("/"),
  WorkspacePicker: ({ onSelect }: { onSelect?: (p: string) => void }) => (
    <button type="button" onClick={() => onSelect?.("/home/me/repo")}>
      pick-workspace
    </button>
  ),
}));

const saved = vi.hoisted(() => ({ agents: {} as Record<string, object> }));
vi.mock("@/hooks/useExecutionDefaults", async (orig) => ({
  ...(await orig<typeof ExecutionDefaultsModule>()),
  useExecutionDefaults: () => ({
    data: { new_chats: {}, agents: saved.agents },
    refetch: vi.fn(),
  }),
}));
vi.mock("@/hooks/useHarnessIdentities", async (orig) => ({
  ...(await orig<typeof HarnessIdentitiesModule>()),
  useHarnessIdentities: () => ({ identities: [], error: null }),
}));

const AGENTS: AvailableAgent[] = [
  testAgent("ag_1", "polly", { display_name: "Polly", harness: "claude-sdk" }),
  testAgent("ag_claude_native", "claude-native-ui", {
    display_name: "Claude Code",
    harness: "claude-native",
  }),
];

const mutateAsync = vi.fn();
const updateMutateAsync = vi.fn();

beforeEach(() => {
  saved.agents = {};
  mutateAsync.mockReset().mockResolvedValue({ id: "st_new" });
  updateMutateAsync.mockReset().mockResolvedValue({ id: "st_1" });
  vi.mocked(agentsHook.useAvailableAgents).mockReturnValue({
    data: AGENTS,
  } as unknown as ReturnType<typeof agentsHook.useAvailableAgents>);
  vi.mocked(hostsHook.useHosts).mockReturnValue({
    data: [{ host_id: "host_1", name: "laptop", owner: "me", status: "online" }],
  } as unknown as ReturnType<typeof hostsHook.useHosts>);
  vi.mocked(scheduledHooks.useCreateScheduledTask).mockReturnValue({
    mutateAsync,
    isPending: false,
  } as unknown as ReturnType<typeof scheduledHooks.useCreateScheduledTask>);
  vi.mocked(scheduledHooks.useUpdateScheduledTask).mockReturnValue({
    mutateAsync: updateMutateAsync,
    isPending: false,
  } as unknown as ReturnType<typeof scheduledHooks.useUpdateScheduledTask>);
});

afterEach(() => cleanup());

function render(ui: ReactNode) {
  return renderUi(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
}

function openPicker() {
  const trigger = screen.getByTestId("execution-defaults-trigger");
  if (trigger.getAttribute("aria-expanded") !== "true")
    fireEvent.pointerDown(trigger, { button: 0 });
}

function closePicker() {
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
}

function targetRow(agentId: string) {
  const row = document.querySelector<HTMLElement>(`[data-agent-id="${agentId}"]`);
  if (!row) throw new Error(`No picker row for ${agentId}`);
  return row;
}

function pickTarget(agentId: string) {
  openPicker();
  fireEvent.click(targetRow(agentId));
  closePicker();
}

function leaveAgent() {
  openPicker();
  fireEvent.click(screen.getByTestId("execution-defaults-no-agent"));
  closePicker();
}

function fillRequired() {
  fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "N" } });
  fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "P" } });
}

function renderDialog(onOpenChange: (open: boolean) => void = vi.fn()) {
  return render(<CreateScheduledTaskDialog open onOpenChange={onOpenChange} />);
}

/** Render inside a CapabilitiesProvider that advertises managed sandboxes. */
function renderWithSandboxes(onOpenChange: (open: boolean) => void = vi.fn()) {
  return render(
    <CapabilitiesProvider
      info={{ ...SERVER_INFO_OFFLINE_FALLBACK, managed_sandboxes_enabled: true }}
    >
      <CreateScheduledTaskDialog open onOpenChange={onOpenChange} />
    </CapabilitiesProvider>,
  );
}

function scheduledTask(overrides: Partial<ScheduledTasksApiModule.ScheduledTask> = {}) {
  return {
    id: "st_1",
    name: "Morning brief",
    prompt: "Summarize overnight activity",
    rrule: "FREQ=DAILY;BYHOUR=8;BYMINUTE=30",
    ownerUserId: null,
    agentId: "ag_1",
    timezone: "America/Los_Angeles",
    createdAt: 1,
    updatedAt: 2,
    modelOverride: null,
    reasoningEffort: null,
    permissionMode: null,
    workspace: null,
    hostId: null,
    executionTarget: "connected_host",
    state: "active",
    lastRunAt: null,
    lastRunStatus: null,
    lastRunConversationId: null,
    nextRunAt: null,
    ...overrides,
  } satisfies ScheduledTasksApiModule.ScheduledTask;
}

it("lists harnesses above agents in one popup", () => {
  vi.mocked(agentsHook.useAvailableAgents).mockReturnValue({
    data: [
      ...AGENTS,
      testAgent("ag_grok", "grok", {
        display_name: "Grok Build",
        harness: "grok",
        acpHarness: true,
      }),
    ],
  } as unknown as ReturnType<typeof agentsHook.useAvailableAgents>);
  renderDialog();
  openPicker();
  expect(screen.getAllByRole("menu")).toHaveLength(1);
  const polly = targetRow("ag_1");
  for (const id of ["ag_claude_native", "ag_grok"])
    expect(
      targetRow(id).compareDocumentPosition(polly) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
});

it("offers only eligible managed accounts and stores an explicit grant reference", async () => {
  const registry = await import("@/lib/mcpRegistry");
  const authorized = {
    id: "tracker",
    title: "Tracker account",
    auth: "bearer",
    connected: true,
    automation_grant: "a".repeat(64),
    access: { tools: ["read"] },
    tools: ["read"],
  };
  const fetchCatalog = vi.spyOn(registry, "registryRequest").mockResolvedValue({
    data: [
      authorized,
      { ...authorized, id: "blocked", title: "No access", access: { tools: [] } },
      {
        ...authorized,
        id: "browser-only",
        title: "Another session",
        access: { tools: ["read"], session_id: "chat" },
      },
    ],
  });
  try {
    render(
      <CapabilitiesProvider
        info={{ ...SERVER_INFO_OFFLINE_FALLBACK, enabled_connections: ["mcp"] }}
      >
        <CreateScheduledTaskDialog
          open
          onOpenChange={vi.fn()}
          initialName="Build"
          initialPrompt="Review"
        />
      </CapabilitiesProvider>,
    );
    const option = await screen.findByRole("switch", { name: "Tracker account" });
    expect(option).not.toBeChecked();
    expect(screen.queryByText("No access")).toBeNull();
    expect(screen.queryByText("Another session")).toBeNull();
    fireEvent.click(option);
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0].mcpAccounts).toEqual({
      tracker: authorized.automation_grant,
    });
  } finally {
    fetchCatalog.mockRestore();
  }
});

it("follows project defaults until a manual pick and saves one catch-up window", async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CapabilitiesProvider
        info={{ ...SERVER_INFO_OFFLINE_FALLBACK, features: { automations_v2: true } }}
      >
        <CreateScheduledTaskDialog
          open
          onOpenChange={vi.fn()}
          initialName="Build"
          initialPrompt="Review"
        />
      </CapabilitiesProvider>
    </QueryClientProvider>,
  );
  const project = await screen.findByLabelText("Project (optional)");
  async function pick(trigger: HTMLElement, name: string) {
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name }));
  }
  const missed = screen.getByLabelText("After downtime");
  expect(missed).toHaveTextContent("Skip missed runs");
  await pick(project, "One");
  expect(screen.getByTestId("execution-defaults-trigger")).toHaveTextContent("Claude Code");
  expect(screen.getByTestId("task-workspace-browse")).toHaveTextContent("/one");
  await pick(project, "Two");
  expect(screen.getByTestId("task-workspace-browse")).toHaveTextContent("/two");
  await pick(project, "No project");
  expect(screen.queryByTestId("task-workspace-browse")).toBeNull();
  pickTarget("ag_1");
  await pick(project, "One");
  await pick(missed, "Run once if less than an hour late");
  fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
  await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
  expect(mutateAsync.mock.calls[0][0]).toMatchObject({
    agentId: "ag_1",
    projectId: "p1",
    hostId: "host_1",
    workspace: "/one",
    catchUpSeconds: 3600,
  });
});

describe("CreateScheduledTaskDialog validation", () => {
  // TRIUNE-FULL-AUDIT-a3bf74d626c7b3
  it.skip("keeps submit disabled until name + prompt are set (agent defaults to the first)", () => {
    renderDialog();
    const submit = screen.getByTestId("create-scheduled-task-submit");
    expect(submit).toHaveTextContent("Create automation");
    // Agent is never blank — the picker resolves a default (first agent) — so
    // only name + prompt gate submit.
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "Nightly" } });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "Do it" } });
    expect(submit).toBeEnabled();
  });

  // TRIUNE-FULL-AUDIT-de5509aaf1ce92
  it.skip("pins a workspace only after the full-screen browser confirms", () => {
    renderDialog();
    const hostTrigger = screen.getByTestId("task-host-trigger");
    fireEvent.pointerDown(hostTrigger, new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    fireEvent.click(hostTrigger);
    fireEvent.click(screen.getByRole("option", { name: /laptop/ }));

    fireEvent.click(screen.getByTestId("task-workspace-browse"));
    expect(screen.getByTestId("workspace-picker-dialog")).toBeInTheDocument();
    expect(screen.queryByText("/home/me/repo")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "pick-workspace" }));

    expect(screen.queryByTestId("workspace-picker-dialog")).toBeNull();
    expect(screen.getAllByText("/home/me/repo")).toHaveLength(2);
  });
});

describe("CreateScheduledTaskDialog prefill (seed-on-open + reset)", () => {
  // TRIUNE-FULL-AUDIT-aaf84b2f456bc4
  it.skip("seeds Name + Prompt from initialName/initialPrompt when opened", () => {
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={vi.fn()}
        initialName="Daily morning brief"
        initialPrompt="Summarize overnight activity."
      />,
    );
    expect((screen.getByTestId("task-name-input") as HTMLInputElement).value).toBe(
      "Daily morning brief",
    );
    expect((screen.getByTestId("task-prompt-input") as HTMLTextAreaElement).value).toBe(
      "Summarize overnight activity.",
    );
  });

  // TRIUNE-FULL-AUDIT-23d20038a97371
  it.skip("starts EMPTY when opened with no initial values (manual path)", () => {
    render(<CreateScheduledTaskDialog open onOpenChange={vi.fn()} />);
    expect((screen.getByTestId("task-name-input") as HTMLInputElement).value).toBe("");
    expect((screen.getByTestId("task-prompt-input") as HTMLTextAreaElement).value).toBe("");
  });

  // TRIUNE-FULL-AUDIT-d2d6d83eed129e
  it.skip("does not clobber user edits while the dialog stays open", () => {
    const { rerender } = render(
      <CreateScheduledTaskDialog open onOpenChange={vi.fn()} initialName="Seed" />,
    );
    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "Edited" } });
    // A re-render with the SAME open+props must not re-seed over the edit.
    rerender(<CreateScheduledTaskDialog open onOpenChange={vi.fn()} initialName="Seed" />);
    expect((screen.getByTestId("task-name-input") as HTMLInputElement).value).toBe("Edited");
  });

  // TRIUNE-FULL-AUDIT-a3d40409d7ef5e
  it.skip("reseeds on a fresh open, and a no-prefill reopen starts empty (no stale leak)", () => {
    const { rerender } = render(
      <CreateScheduledTaskDialog open={false} onOpenChange={vi.fn()} initialName="First" />,
    );
    // Open with "First".
    rerender(<CreateScheduledTaskDialog open onOpenChange={vi.fn()} initialName="First" />);
    expect((screen.getByTestId("task-name-input") as HTMLInputElement).value).toBe("First");

    // Close (resetForm clears), then reopen with NO prefill → empty.
    rerender(<CreateScheduledTaskDialog open={false} onOpenChange={vi.fn()} />);
    rerender(<CreateScheduledTaskDialog open onOpenChange={vi.fn()} />);
    expect((screen.getByTestId("task-name-input") as HTMLInputElement).value).toBe("");
  });
});

describe("CreateScheduledTaskDialog edit mode", () => {
  // TRIUNE-FULL-AUDIT-da1fe370ab9fef
  it.skip("seeds fields from the scheduled task and uses edit copy", () => {
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={vi.fn()}
        editingTask={scheduledTask({ agentId: "ag_1" })}
      />,
    );
    expect(screen.getByText("Edit automation")).toBeInTheDocument();
    expect(screen.getByText(/Update this recurring agent session/i)).toBeInTheDocument();
    expect(screen.getByTestId("create-scheduled-task-submit")).toHaveTextContent("Save changes");
    expect((screen.getByTestId("task-name-input") as HTMLInputElement).value).toBe("Morning brief");
    expect((screen.getByTestId("task-prompt-input") as HTMLTextAreaElement).value).toBe(
      "Summarize overnight activity",
    );
    // Edit mode offers the same picker create does, seeded with the task's own
    // agent — the harness of an existing automation is changeable.
    expect(screen.getByTestId("execution-defaults-trigger")).toHaveTextContent("Polly");
    expect(screen.getByTestId("schedule-time")).toHaveValue("08:30 AM");
  });

  // TRIUNE-FULL-AUDIT-33e2ff6496d737
  it.skip("keeps a task bound to an agent the picker hides instead of retargeting it", () => {
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={vi.fn()}
        editingTask={scheduledTask({ agentId: "ag_gone" })}
      />,
    );
    // Without the edit-mode fallback this would silently resolve to the first
    // listed agent and switch the harness on the next save.
    expect(screen.getByTestId("execution-defaults-trigger")).toHaveTextContent("ag_gone");
  });

  it("sends agentId when the harness is switched, clearing the old agent's settings", async () => {
    render(<CreateScheduledTaskDialog open onOpenChange={vi.fn()} editingTask={scheduledTask()} />);
    leaveAgent();
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));

    await waitFor(() => expect(updateMutateAsync).toHaveBeenCalledTimes(1));
    const { input } = updateMutateAsync.mock.calls[0][0];
    expect(input.agentId).toBe("ag_claude_native");
    expect(input.executionOverrides).toEqual({});
  });

  // TRIUNE-FULL-AUDIT-bf0971e55ead5d
  it.skip("round-trips non-quarter-hour edit times through the update payload", async () => {
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={vi.fn()}
        editingTask={scheduledTask({ rrule: "FREQ=DAILY;BYHOUR=17;BYMINUTE=7" })}
      />,
    );
    expect(screen.getByTestId("schedule-time")).toHaveValue("05:07 PM");
    fireEvent.click(screen.getByTestId("schedule-time-picker-trigger"));
    expect(screen.getByTestId("schedule-hour-05")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("schedule-minute-07")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("schedule-period-PM")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(updateMutateAsync).toHaveBeenCalledTimes(1));
    expect(updateMutateAsync.mock.calls[0][0].input.rrule).toBe("FREQ=DAILY;BYHOUR=17;BYMINUTE=7");
  });

  // TRIUNE-FULL-AUDIT-75ee2fb0219aa9
  it.skip("submits supported edits through the update mutation without changing agent defaults", async () => {
    render(<CreateScheduledTaskDialog open onOpenChange={vi.fn()} editingTask={scheduledTask()} />);
    fireEvent.change(screen.getByTestId("task-name-input"), {
      target: { value: "Updated brief" },
    });
    fireEvent.change(screen.getByTestId("task-prompt-input"), {
      target: { value: "Updated prompt" },
    });
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));

    await waitFor(() => expect(updateMutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(updateMutateAsync.mock.calls[0][0]).toEqual({
      id: "st_1",
      input: {
        name: "Updated brief",
        prompt: "Updated prompt",
        rrule: "FREQ=DAILY;BYHOUR=8;BYMINUTE=30",
        timezone: "America/Los_Angeles",
      },
    });
  });

  it("keeps the task's settings when the pick lands back on its own agent", async () => {
    // Switching away and back is not a rebind, so the stored model/effort/
    // permission must survive it — the clear is only justified by a real switch.
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={vi.fn()}
        editingTask={scheduledTask({
          agentId: "ag_claude_native",
          modelOverride: "opus",
          reasoningEffort: "high",
          permissionMode: "acceptEdits",
        })}
      />,
    );
    pickTarget("ag_1");
    leaveAgent();
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));

    await waitFor(() => expect(updateMutateAsync).toHaveBeenCalledTimes(1));
    const { input } = updateMutateAsync.mock.calls[0][0];
    expect(input).not.toHaveProperty("agentId");
    expect(input).not.toHaveProperty("executionOverrides");
  });

  it("keeps the task's settings when the current agent is re-picked", async () => {
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={vi.fn()}
        editingTask={scheduledTask({
          agentId: "ag_claude_native",
          permissionMode: "bypassPermissions",
        })}
      />,
    );
    pickTarget("ag_claude_native");
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));

    await waitFor(() => expect(updateMutateAsync).toHaveBeenCalledTimes(1));
    const { input } = updateMutateAsync.mock.calls[0][0];
    expect(input).not.toHaveProperty("agentId");
    expect(input).not.toHaveProperty("executionOverrides");
  });

  // TRIUNE-FULL-AUDIT-c5e5ecaae9d339
  it.skip("blocks update when the existing RRULE cannot be represented by the form", () => {
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={vi.fn()}
        editingTask={scheduledTask({ rrule: "FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0" })}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("This schedule can't be edited");
    expect(screen.getByTestId("create-scheduled-task-submit")).toBeDisabled();
  });
});

describe("CreateScheduledTaskDialog sandbox mode", () => {
  // Open the Host <Select> the Radix-in-jsdom way (see ForkSessionDialog.test).
  function openHostSelect() {
    const trigger = screen.getByTestId("task-host-trigger");
    fireEvent.pointerDown(trigger, new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    fireEvent.click(trigger);
  }

  // TRIUNE-FULL-AUDIT-0742eb38adf0d9
  it.skip("offers no sandbox host option when the server does not advertise managed sandboxes", () => {
    renderDialog();
    openHostSelect();
    expect(screen.queryByTestId("task-host-sandbox-option")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-9c23ba523afeb9
  it.skip("offers a sandbox option in the host picker when enabled; choosing it enters sandbox mode", () => {
    renderWithSandboxes();
    expect(
      screen.getByText("Leave unset to run on your connected host when the automation fires."),
    ).toBeInTheDocument();
    openHostSelect();
    fireEvent.click(screen.getByTestId("task-host-sandbox-option"));
    // Sandbox mode swaps the helper text to the fresh-sandbox copy (no separate
    // checkbox), and the connected-host workspace picker never appears.
    expect(
      screen.getByText(
        "Provisions a fresh sandbox for each run. Shutdown follows the server’s sandbox configuration.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("pick-workspace")).not.toBeInTheDocument();
  });

  it("submits execution_target=managed_sandbox with no host/workspace when the sandbox option is chosen", async () => {
    renderWithSandboxes();
    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "Nightly" } });
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "Do it" } });
    openHostSelect();
    fireEvent.click(screen.getByTestId("task-host-sandbox-option"));

    const submit = screen.getByTestId("create-scheduled-task-submit");
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    const arg = mutateAsync.mock.calls[0][0];
    expect(arg).toMatchObject({ executionTarget: "managed_sandbox" });
    expect(arg).not.toHaveProperty("hostId");
    expect(arg).not.toHaveProperty("workspace");
    expect(arg).not.toHaveProperty("executionOverrides");
  });

  it("clears an inherited account and speed only while a sandbox runs the task", async () => {
    saved.agents = { ag_1: { account: "identity_work", speed: "priority", model: "opus" } };
    renderWithSandboxes();
    fillRequired();
    pickTarget("ag_1");
    openHostSelect();
    fireEvent.click(screen.getByTestId("task-host-sandbox-option"));
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0].executionOverrides).toEqual({ account: null, speed: null });

    cleanup();
    renderWithSandboxes();
    fillRequired();
    pickTarget("ag_1");
    openHostSelect();
    fireEvent.click(screen.getByTestId("task-host-sandbox-option"));
    openHostSelect();
    fireEvent.click(screen.getByRole("option", { name: "laptop" }));
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));
    expect(mutateAsync.mock.calls[1][0]).toMatchObject({ hostId: "host_1" });
    expect(mutateAsync.mock.calls[1][0]).not.toHaveProperty("executionOverrides");
  });
});

describe("CreateScheduledTaskDialog submit", () => {
  it("submits required fields with the built RRULE and omits host/workspace when unset", async () => {
    renderDialog();
    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "Nightly" } });
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "Do it" } });

    const submit = screen.getByTestId("create-scheduled-task-submit");
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    const arg = mutateAsync.mock.calls[0][0];
    expect(arg).toMatchObject({
      name: "Nightly",
      prompt: "Do it",
      // Default agent = first after sortAgentsForDisplay (harness rows rank
      // first, so the Claude Code harness is the default) — matches NewChatDialog.
      agentId: "ag_claude_native",
      // Default schedule model is daily at 09:00.
      rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    });
    expect(arg).not.toHaveProperty("hostId");
    expect(arg).not.toHaveProperty("workspace");
    // Timezone has no visible control but is still inferred + sent: a non-empty
    // IANA-ish string (whatever the test env's local zone resolves to).
    expect(typeof arg.timezone).toBe("string");
    expect(arg.timezone.length).toBeGreaterThan(0);
  });

  // With the model/effort controls left at their Default (unselected) state, the
  // create body carries agent_id and NO model_override / reasoning_effort,
  // whether the pick is a bare harness (claude-native) or a plain agent (polly).
  it("maps a bare-harness pick to its agent_id, never sends model/effort", async () => {
    renderDialog();
    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "N" } });
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "P" } });
    pickTarget("ag_claude_native");
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    const arg = mutateAsync.mock.calls[0][0];
    expect(arg.agentId).toBe("ag_claude_native");
    expect(arg).not.toHaveProperty("executionOverrides");
  });

  // TRIUNE-FULL-AUDIT-b72723927993eb
  it.skip("maps an agent pick to its agent_id, never sends model/effort", async () => {
    renderDialog();
    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "N" } });
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "P" } });
    pickTarget("ag_1");
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    const arg = mutateAsync.mock.calls[0][0];
    expect(arg.agentId).toBe("ag_1");
    expect(arg).not.toHaveProperty("executionOverrides");
  });

  // TRIUNE-FULL-AUDIT-b268679df70f3b
  it.skip("does not render a visible timezone picker (inferred silently)", () => {
    renderDialog();
    expect(screen.queryByTestId("task-timezone-trigger")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-6ecedfe44d78eb
  it.skip("renders the Time field as an input with a compact picker trigger", () => {
    renderDialog();
    const timeField = screen.getByTestId("schedule-time");
    expect(timeField.tagName).toBe("INPUT");
    expect(timeField).toHaveAttribute("placeholder", "5:00 PM");
    expect(timeField).toHaveClass("text-ui");
    expect(screen.getByTestId("schedule-time-picker-trigger")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f8f8707a870cdb
  it.skip("lays out Frequency and Time in one compact row", () => {
    renderDialog();
    const row = screen.getByTestId("schedule-frequency-time-row");
    expect(row).toContainElement(screen.getByText("Frequency"));
    expect(row).toContainElement(screen.getByText("Time"));
    expect(row).toContainElement(screen.getByTestId("schedule-preset-trigger"));
    expect(row).toContainElement(screen.getByTestId("schedule-time"));
    expect(row).toHaveClass("sm:grid-cols-2", "sm:gap-6");
    expect(screen.getByTestId("schedule-frequency-control")).toHaveClass("w-full");
    expect(screen.getByTestId("schedule-time-control")).toHaveClass("w-full");
    expect(screen.getByTestId("schedule-preset-trigger")).toHaveClass("w-full");
  });

  // TRIUNE-FULL-AUDIT-89e7d1996ed49f
  it.skip("lays out Host full-width like the other top-level fields", () => {
    renderDialog();
    const hostField = screen.getByTestId("task-host-field");
    const hostTrigger = screen.getByTestId("task-host-trigger");
    expect(hostField).not.toHaveClass("sm:w-64");
    expect(hostField).toContainElement(hostTrigger);
    expect(hostTrigger).toHaveClass("w-full");
  });

  // TRIUNE-FULL-AUDIT-274e1cf2d7e35c
  it.skip("keeps the footer visible by letting only the dialog body scroll", () => {
    renderDialog();
    expect(screen.getByTestId("create-scheduled-task-dialog")).toHaveClass("flex", "flex-col");
    expect(screen.getByTestId("scheduled-task-dialog-body")).toHaveClass(
      "min-h-0",
      "flex-1",
      "overflow-y-auto",
    );
    expect(document.querySelector('[data-slot="dialog-footer"]')).toHaveClass("shrink-0");
  });

  // TRIUNE-FULL-AUDIT-3c3bc289fbd216
  it.skip("chooses a non-quarter-hour time from the compact picker", async () => {
    renderDialog();
    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "T" } });
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "P" } });
    fireEvent.click(screen.getByTestId("schedule-time-picker-trigger"));
    fireEvent.click(await screen.findByTestId("schedule-hour-05"));
    fireEvent.click(screen.getByTestId("schedule-minute-07"));
    fireEvent.click(screen.getByTestId("schedule-period-PM"));
    expect(screen.getByTestId("schedule-time")).toHaveValue("05:07 PM");

    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0].rrule).toBe("FREQ=DAILY;BYHOUR=17;BYMINUTE=7");
  });

  // TRIUNE-FULL-AUDIT-48ee8fcd36bff1
  it.skip("shows all minute choices in the compact picker", async () => {
    renderDialog();
    fireEvent.click(screen.getByTestId("schedule-time-picker-trigger"));
    const minuteColumn = await screen.findByTestId("schedule-minute-column");
    expect(minuteColumn.querySelectorAll('[data-testid^="schedule-minute-"]')).toHaveLength(60);
    expect(screen.getByTestId("schedule-minute-00")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-01")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-15")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-30")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-45")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-59")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-d080a0e26be363
  it.skip("makes overflowing picker columns scrollable without closing the picker", async () => {
    renderDialog();
    fireEvent.click(screen.getByTestId("schedule-time-picker-trigger"));
    const hourColumn = await screen.findByTestId("schedule-hour-column");
    expect(hourColumn).toHaveClass("overflow-y-auto", "overscroll-contain");
    expect(screen.getByTestId("schedule-minute-column")).toHaveClass("overflow-y-auto");

    fireEvent.wheel(hourColumn, { deltaY: 120 });
    expect(screen.getByTestId("schedule-time-picker")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-a8f5755361a7ba
  it.skip("renders all minute values and selects a non-quarter-hour minute", async () => {
    renderDialog();
    fireEvent.click(screen.getByTestId("schedule-time-picker-trigger"));
    const minuteColumn = screen.getByTestId("schedule-minute-column");
    expect(minuteColumn.querySelectorAll('[data-testid^="schedule-minute-"]')).toHaveLength(60);
    expect(screen.getByTestId("schedule-minute-00")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-37")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-59")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("schedule-minute-37"));
    expect(screen.getByTestId("schedule-time")).toHaveValue("09:37 AM");

    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "T" } });
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "P" } });
    const submit = screen.getByTestId("create-scheduled-task-submit");
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0].rrule).toBe("FREQ=DAILY;BYHOUR=9;BYMINUTE=37");
  });

  // TRIUNE-FULL-AUDIT-00d9cf275527a4
  it.skip("round-trips the current non-quarter-hour minute as the selected picker value", () => {
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={vi.fn()}
        editingTask={scheduledTask({ rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=7" })}
      />,
    );
    fireEvent.click(screen.getByTestId("schedule-time-picker-trigger"));
    expect(screen.getByTestId("schedule-minute-00")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-07")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("schedule-minute-15")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-30")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-45")).toBeInTheDocument();
    expect(screen.getByTestId("schedule-minute-08")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-d4122982117a4e
  it.skip("typing a non-quarter-hour time flows into the submitted RRULE", async () => {
    renderDialog();
    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "T" } });
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "P" } });
    fireEvent.change(screen.getByTestId("schedule-time"), { target: { value: "5:07 PM" } });

    const submit = screen.getByTestId("create-scheduled-task-submit");
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    // Default preset is Daily -> 17:07.
    expect(mutateAsync.mock.calls[0][0].rrule).toBe("FREQ=DAILY;BYHOUR=17;BYMINUTE=7");
  });

  it("does not canonicalize partial time input while the field is focused", () => {
    renderDialog();
    const timeField = screen.getByTestId("schedule-time");

    timeField.focus();
    fireEvent.change(timeField, { target: { value: "" } });
    fireEvent.change(timeField, { target: { value: "1" } });
    expect(timeField).toHaveValue("1");
    fireEvent.change(timeField, { target: { value: "1:" } });
    expect(timeField).toHaveValue("1:");
    fireEvent.change(timeField, { target: { value: "1:15" } });
    expect(timeField).toHaveValue("1:15");
    expect(screen.queryByTestId("schedule-error")).toBeNull();

    fireEvent.blur(timeField);
    expect(timeField).toHaveValue("01:15 AM");
  });

  // TRIUNE-FULL-AUDIT-1c65fbcb3db638
  it.skip("canonicalizes typed time on blur", () => {
    renderDialog();
    const timeField = screen.getByTestId("schedule-time");
    fireEvent.change(timeField, { target: { value: "17:07" } });
    fireEvent.blur(timeField);
    expect(timeField).toHaveValue("05:07 PM");
  });

  // TRIUNE-FULL-AUDIT-ea87ec27a8d154
  it.skip("uses text-ui for dialog text fields that wrap shared primitives", () => {
    renderDialog();
    expect(screen.getByTestId("task-name-input")).toHaveClass("text-ui");
    expect(screen.getByTestId("task-prompt-input")).toHaveClass("text-ui");
  });

  // TRIUNE-FULL-AUDIT-eae5f40bd898d5
  it.skip("blocks submit while the typed time is invalid", async () => {
    renderDialog();
    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "T" } });
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "P" } });
    fireEvent.change(screen.getByTestId("schedule-time"), { target: { value: "25:99" } });
    expect(screen.getByTestId("schedule-error")).toHaveTextContent("Enter a valid time");
    expect(screen.getByTestId("create-scheduled-task-submit")).toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-7409f87f829af4
  it.skip("Hourly preset shows a minute-only text input", async () => {
    renderDialog();
    fireEvent.keyDown(screen.getByTestId("schedule-preset-trigger"), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "Hourly" }));
    const minuteField = screen.getByTestId("schedule-minute");
    expect(minuteField.tagName).toBe("INPUT");
    expect(minuteField).toHaveClass("text-ui");
    expect(minuteField).toHaveAttribute("placeholder", "0");
    expect(screen.queryByTestId("schedule-time-picker-trigger")).toBeNull();
    fireEvent.change(minuteField, { target: { value: "7" } });
    fireEvent.change(screen.getByTestId("task-name-input"), { target: { value: "T" } });
    fireEvent.change(screen.getByTestId("task-prompt-input"), { target: { value: "P" } });
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0].rrule).toBe("FREQ=HOURLY;BYMINUTE=7");
  });

  // TRIUNE-FULL-AUDIT-3b8524afc3302a
  it.skip("Hourly preset strips non-digits, caps to two digits, and clamps above 59", async () => {
    renderDialog();
    fireEvent.keyDown(screen.getByTestId("schedule-preset-trigger"), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "Hourly" }));
    const minuteField = screen.getByTestId("schedule-minute");

    fireEvent.change(minuteField, { target: { value: "a:-" } });
    expect(minuteField).toHaveValue("");
    fireEvent.change(minuteField, { target: { value: "3a" } });
    expect(minuteField).toHaveValue("3");
    fireEvent.blur(minuteField);
    expect(minuteField).toHaveValue("3");
    fireEvent.change(minuteField, { target: { value: "75" } });
    expect(minuteField).toHaveValue("59");
    fireEvent.change(minuteField, { target: { value: "123" } });
    expect(minuteField).toHaveValue("12");
  });

  // TRIUNE-FULL-AUDIT-c22b8d7c031b26
  it.skip("offers exactly the four frequency presets with no Custom entry point", async () => {
    renderDialog();
    // Open the frequency Select (keyboard is the reliable jsdom path).
    fireEvent.keyDown(screen.getByTestId("schedule-preset-trigger"), { key: "Enter" });
    const options = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(options).toEqual(["Hourly", "Daily", "Weekdays", "Weekly"]);
    expect(options).not.toContain("Custom");
    // The Custom-only sub-controls are not reachable from this form.
    expect(screen.queryByTestId("custom-freq-trigger")).toBeNull();
    expect(screen.queryByTestId("custom-interval")).toBeNull();
    expect(screen.queryByTestId("schedule-month-trigger")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-2ab7efa963e34e
  it.skip("does not render the 'Reads as' schedule preview", () => {
    renderDialog();
    expect(screen.queryByTestId("schedule-preview")).toBeNull();
    expect(screen.queryByText(/Reads as:/i)).toBeNull();
  });
});

describe("CreateScheduledTaskDialog execution settings", () => {
  const polly = { harness: "claude-native", model: "sonnet", approval: "plan" };
  const summary = () => screen.getByTestId("execution-defaults-trigger");

  it("saves only the fields that differ from the agent", async () => {
    saved.agents = { ag_1: polly };
    renderDialog();
    fillRequired();
    pickTarget("ag_1");
    expect(summary()).toHaveTextContent("Sonnet");
    openPicker();
    fireEvent.click(document.querySelector('[data-model-id="opus"]')!);
    fireEvent.click(document.querySelector('[data-effort-level="high"]')!);
    closePicker();
    expect(summary()).toHaveTextContent("Opus");
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({
      agentId: "ag_1",
      executionOverrides: { model: "opus", effort: "high" },
    });
  });

  it("returns a field to the agent's own setting", async () => {
    saved.agents = { ag_1: polly };
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={vi.fn()}
        editingTask={scheduledTask({ executionOverrides: { model: "opus", effort: "high" } })}
      />,
    );
    openPicker();
    expect(screen.getByTestId("execution-defaults-model-source")).toHaveTextContent(
      "Inherit (Sonnet)",
    );
    fireEvent.click(screen.getByTestId("execution-defaults-model-source"));
    closePicker();
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    await waitFor(() => expect(updateMutateAsync).toHaveBeenCalledTimes(1));
    expect(updateMutateAsync.mock.calls[0][0].input.executionOverrides).toEqual({ effort: "high" });
  });

  it.each([
    { inheritedMode: "bypassPermissions", asks: true },
    { inheritedMode: "plan", asks: false },
  ])("asks before unattended runs use $inheritedMode: $asks", async ({ inheritedMode, asks }) => {
    saved.agents = { ag_1: { ...polly, approval: inheritedMode } };
    if (asks) mutateAsync.mockRejectedValueOnce(needsConsent());
    renderDialog();
    fillRequired();
    pickTarget("ag_1");
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    if (asks) {
      const confirm = await screen.findByRole("button", { name: "Allow and save" });
      expect(mutateAsync).toHaveBeenCalledTimes(1);
      expect(mutateAsync.mock.calls[0][0]).not.toHaveProperty("confirmBroaderPermissions");
      fireEvent.click(confirm);
    }
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(asks ? 2 : 1));
    expect(mutateAsync.mock.calls.at(-1)?.[0].confirmBroaderPermissions).toBe(asks || undefined);
  });

  const firstRevision = "a".repeat(64);
  const needsConsent = (approval = "bypassPermissions", revision = firstRevision) =>
    new ScheduledTaskApiError("Confirm it.", 409, "permission_confirmation_required", {
      revision,
      approval,
      harness: "claude-native",
      agent: "Polly",
      agent_version: 3,
      account: "Studio",
      execution_target: "connected_host",
      host_id: "host_1",
      workspace: "/repo",
      additional_workspace_roots: ["/shared"],
    });

  it("keeps the draft and never submits a bare flag for an incomplete challenge", async () => {
    mutateAsync.mockRejectedValueOnce(
      new ScheduledTaskApiError("Confirm it.", 409, "permission_confirmation_required"),
    );
    renderDialog();
    fillRequired();
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    expect(await screen.findByTestId("create-error")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Allow and save" })).toBeNull();
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });

  it("asks when only the server knows that the agent's permissions became broader", async () => {
    saved.agents = { ag_1: polly };
    mutateAsync.mockRejectedValueOnce(needsConsent());
    renderDialog();
    fillRequired();
    pickTarget("ag_1");
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));
    expect(
      await screen.findByRole("dialog", { name: "Allow broader permissions?" }),
    ).toHaveTextContent("Bypass permissions");
    fireEvent.click(await screen.findByRole("button", { name: "Allow and save" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));
    const [first, second] = mutateAsync.mock.calls.map(([input]) => input);
    expect(first).not.toHaveProperty("confirmBroaderPermissions");
    expect(second).toEqual({
      ...first,
      confirmBroaderPermissions: true,
      permissionRevision: firstRevision,
    });
    expect(screen.queryByTestId("create-error")).toBeNull();
  });

  it("lets the owner release an automation whose agent got broader permissions", async () => {
    saved.agents = { ag_1: { ...polly, approval: "bypassPermissions" } };
    vi.mocked(scheduledHooks.useScheduledTaskRuns).mockReturnValue({
      data: [{ errorCode: "permission_confirmation_required" }],
    } as ReturnType<typeof scheduledHooks.useScheduledTaskRuns>);
    onTestFinished(() => {
      vi.mocked(scheduledHooks.useScheduledTaskRuns).mockReset();
    });
    const newRevision = "b".repeat(64);
    updateMutateAsync
      .mockRejectedValueOnce(needsConsent("acceptEdits"))
      .mockRejectedValueOnce(needsConsent("bypassPermissions", newRevision));
    const onOpenChange = vi.fn();
    render(
      <CreateScheduledTaskDialog
        open
        onOpenChange={onOpenChange}
        editingTask={scheduledTask({
          lastRunStatus: "failed",
          executionOverrides: { effort: "high" },
        })}
      />,
    );
    expect(scheduledHooks.useScheduledTaskRuns).toHaveBeenLastCalledWith("st_1", true);
    expect(screen.getByText(/The last run didn’t start/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("create-scheduled-task-submit"));

    const consent = await screen.findByRole("dialog", { name: "Allow broader permissions?" });
    for (const detail of ["“Accept edits”", "Polly", "Studio", "laptop", "/repo", "/shared"]) {
      expect(consent).toHaveTextContent(detail);
    }
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(within(consent).getByRole("button", { name: "Allow and save" }));
    const refreshed = await screen.findByRole("dialog", { name: "Allow broader permissions?" });
    expect(refreshed).toHaveTextContent("“Bypass permissions”");
    expect(within(refreshed).getByRole("alert")).toBeVisible();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(updateMutateAsync).toHaveBeenCalledTimes(2);
    fireEvent.click(within(refreshed).getByRole("button", { name: "Allow and save" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const [first, second, third] = updateMutateAsync.mock.calls.map(([call]) => call.input);
    expect(first.executionOverrides).toEqual({ effort: "high" });
    expect(second).toEqual({
      ...first,
      confirmBroaderPermissions: true,
      permissionRevision: firstRevision,
    });
    expect(third).toEqual({
      ...first,
      confirmBroaderPermissions: true,
      permissionRevision: newRevision,
    });
  });
});

describe("nested dropdowns do not dismiss the Dialog (isInsidePopper guard)", () => {
  // The guard's decision is pure DOM: is the interaction target inside a Radix
  // popper / Select portal? Unit-test that directly — jsdom can't faithfully
  // reproduce Radix's pointer-capture portal outside-click, so the full
  // "click an option → dialog stays open" path is covered by the live pane
  // verification (see the task report), not here.
  // TRIUNE-FULL-AUDIT-35dc26d20ed926
  it.skip("treats a click inside a Select portal as inside-popper", () => {
    const content = document.createElement("div");
    content.setAttribute("data-slot", "select-content");
    const option = document.createElement("div");
    option.setAttribute("role", "option");
    content.appendChild(option);
    document.body.appendChild(content);
    expect(isInsidePopper(option)).toBe(true);

    const wrapper = document.createElement("div");
    wrapper.setAttribute("data-radix-popper-content-wrapper", "");
    const inner = document.createElement("span");
    wrapper.appendChild(inner);
    document.body.appendChild(wrapper);
    expect(isInsidePopper(inner)).toBe(true);

    const listbox = document.createElement("div");
    listbox.setAttribute("role", "listbox");
    document.body.appendChild(listbox);
    expect(isInsidePopper(listbox)).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-e4d195058a5cc2
  it.skip("treats a click inside the agent DropdownMenu portal as inside-popper", () => {
    const content = document.createElement("div");
    content.setAttribute("data-slot", "dropdown-menu-content");
    const item = document.createElement("div");
    content.appendChild(item);
    document.body.appendChild(content);
    expect(isInsidePopper(item)).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-85031c1036b78b
  it.skip("treats the real backdrop (outside any popper) as NOT inside-popper", () => {
    const backdrop = document.createElement("div");
    document.body.appendChild(backdrop);
    expect(isInsidePopper(backdrop)).toBe(false);
    expect(isInsidePopper(null)).toBe(false);
    expect(isInsidePopper(document.body)).toBe(false);
  });
});

describe("shouldGuardDialogDismiss (backdrop click closes; dropdown-dismiss guarded)", () => {
  function overlayTarget(): Element {
    const overlay = document.createElement("div");
    overlay.setAttribute("data-slot", "dialog-overlay");
    document.body.appendChild(overlay);
    return overlay;
  }
  function popperTarget(): Element {
    const content = document.createElement("div");
    content.setAttribute("data-slot", "select-content");
    const inner = document.createElement("div");
    content.appendChild(inner);
    document.body.appendChild(content);
    return inner;
  }
  function dialogContentTarget(): Element {
    const content = document.createElement("div");
    content.setAttribute("data-slot", "dialog-content");
    document.body.appendChild(content);
    return content;
  }

  it("does NOT guard a genuine backdrop-overlay click → dialog dismisses", () => {
    const target = overlayTarget();
    // Even while a Select is open / just closed / inside grace, a backdrop click
    // must dismiss (the bug was this being swallowed).
    expect(shouldGuardDialogDismiss(target, { selectOpen: true, msSinceSelectClose: 0 })).toBe(
      false,
    );
    expect(shouldGuardDialogDismiss(target, { selectOpen: false, msSinceSelectClose: 10 })).toBe(
      false,
    );
  });

  it("guards a click INSIDE a popper (option pick) → dialog stays open", () => {
    expect(
      shouldGuardDialogDismiss(popperTarget(), { selectOpen: false, msSinceSelectClose: 9999 }),
    ).toBe(true);
  });

  it("guards while a dropdown is open, including clicks inside dialog content", () => {
    expect(
      shouldGuardDialogDismiss(dialogContentTarget(), {
        selectOpen: true,
        msSinceSelectClose: 9999,
      }),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-fbe3859ff2747e
  it.skip("guards while a Select is open, and within the grace window after it closes", () => {
    const plain = document.createElement("div");
    document.body.appendChild(plain);
    // Select currently open → guarded.
    expect(shouldGuardDialogDismiss(plain, { selectOpen: true, msSinceSelectClose: 9999 })).toBe(
      true,
    );
    // Trailing focus-outside within grace → guarded.
    expect(shouldGuardDialogDismiss(plain, { selectOpen: false, msSinceSelectClose: 50 })).toBe(
      true,
    );
    // Well after grace, not in a popper, no select → NOT guarded (would dismiss).
    expect(shouldGuardDialogDismiss(plain, { selectOpen: false, msSinceSelectClose: 500 })).toBe(
      false,
    );
  });
});
