// Modified for Triune.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DefaultAgentControl,
  DefaultModelSettings,
  useHarnessDefaults,
} from "./DefaultModelSettings";
import { readDefaultAgentId, writeDefaultAgentId } from "@/lib/defaultAgentPreferences";
import { readLastAgentId, writeLastAgentId } from "@/lib/agentPreferences";
import { readDefaultModel } from "@/lib/defaultModelPreferences";
import { useHostModelOptions } from "@/hooks/useHosts";

vi.mock("@/hooks/useAvailableAgents", () => ({
  useAvailableAgents: () => ({
    data: [
      { id: "agent-a", name: "codex-native-ui", display_name: "Codex", harness: "codex-native" },
      {
        id: "agent-b",
        name: "review",
        display_name: "Reviewer",
        harness: "codex-native",
        mine: true,
      },
      { id: "agent-c", name: "polly", display_name: "Polly", harness: "claude-sdk" },
      { id: "agent-d", name: "example", display_name: "Example", harness: "acp:example" },
      { id: "agent-e", name: "helper", display_name: "Helper", harness: "codex-native" },
    ],
  }),
}));
vi.mock("@/hooks/useHosts", () => ({
  useHostModelOptions: vi.fn(() => ({
    data: [
      { id: "model-a", displayName: "Model A" },
      { id: "model-b", displayName: "Model B" },
    ],
    isFetching: false,
    error: null,
  })),
}));
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});
afterEach(cleanup);
async function choose(label: string, option: string) {
  fireEvent.pointerDown(screen.getByRole("combobox", { name: label }), {
    button: 0,
    pointerType: "mouse",
  });
  fireEvent.click(await screen.findByRole("option", { name: option }));
}
function AgentSettings({ configured = true }: { configured?: boolean }) {
  const defaults = useHarnessDefaults({
    host_id: "host-a",
    name: "Test host",
    owner: "tester",
    status: "online",
    configured_harnesses: { "codex-native": configured, "acp:example": true, "claude-sdk": true },
  });
  return <DefaultAgentControl defaults={defaults} />;
}

it.each(["New sessions use", "Default model"])(
  "returns focus to %s on Escape without changing defaults",
  async (label) => {
    const user = userEvent.setup();
    render(
      label === "New sessions use" ? (
        <AgentSettings />
      ) : (
        <DefaultModelSettings harness="codex-native" hostId="host-a" />
      ),
    );
    const trigger = screen.getByRole("combobox", { name: label });
    act(() => trigger.focus());
    await user.keyboard("{ArrowDown}");
    const choices = await screen.findAllByRole("option");
    await user.keyboard("{Home}");
    await waitFor(() => expect(choices[0]).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(choices[1]).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(readDefaultAgentId()).toBeNull();
    expect(readDefaultModel("codex-native")).toBeUndefined();
  },
);

it("keeps a saved custom agent identifiable until a harness or Last used replaces it", async () => {
  writeLastAgentId("agent-a");
  writeDefaultAgentId("agent-b");
  render(<AgentSettings />);
  expect(screen.getByRole("combobox")).toHaveTextContent("Reviewer (saved agent)");
  expect(readDefaultAgentId()).toBe("agent-b");
  await choose("New sessions use", "Last used");
  expect(readDefaultAgentId()).toBeNull();
  expect(readLastAgentId()).toBe("agent-a");
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
  const options = await screen.findAllByRole("option");
  expect(options.map((option) => option.textContent)).toEqual(["Last used", "Codex", "Example"]);
});

it("filters harnesses by host while preserving a saved unavailable choice", async () => {
  writeDefaultAgentId("agent-a");
  const { rerender } = render(<AgentSettings />);
  expect(screen.getByRole("combobox")).toHaveTextContent("Codex");
  rerender(<AgentSettings configured={false} />);
  expect(screen.getByRole("combobox")).toHaveTextContent("Codex (unavailable)");
  expect(readDefaultAgentId()).toBe("agent-a");
  await choose("New sessions use", "Example");
  expect(readDefaultAgentId()).toBe("agent-d");
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
  await screen.findByRole("option", { name: "Example" });
  expect(screen.queryByRole("option", { name: /Codex/ })).toBeNull();
});

it.each(["opencode-native", "deepseek-harness", "acp:example"])(
  "skips the catalog for %s without a launch picker",
  (harness) => {
    render(<DefaultModelSettings harness={harness} hostId="host-a" />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(useHostModelOptions).not.toHaveBeenCalled();
  },
);

it.each(["pi-native", "devin-native", "cursor-native", "kiro-native"])(
  "saves the %s launch model and explicit harness default",
  async (harness) => {
    render(<DefaultModelSettings harness={harness} hostId="host-a" />);
    await choose("Default model", "Model A");
    expect(readDefaultModel(harness)).toBe("model-a");
    await choose("Default model", "Harness default");
    expect(readDefaultModel(harness)).toBe("");
  },
);

// TRIUNE-FULL-AUDIT-0e40d15972792f
it("configures independent model defaults without changing the default agent", async () => {
  localStorage.setItem("omnigent:default-agent-id", "chosen-agent");
  const { rerender } = render(<DefaultModelSettings harness="codex-native" hostId="host-a" />);
  await choose("Default model", "Model A");
  expect(readDefaultModel("codex-native")).toBe("model-a");
  rerender(<DefaultModelSettings harness="claude-native" hostId="host-b" />);
  expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(
    "Use last selected model",
  );
  await choose("Default model", "Model B");
  expect(readDefaultModel("claude-native")).toBe("model-b");
  rerender(<DefaultModelSettings harness="codex-native" hostId="host-b" />);
  expect(screen.getByRole("combobox")).toHaveTextContent("Model A");
  rerender(<DefaultModelSettings harness="claude-native" hostId="host-a" />);
  expect(screen.getByRole("combobox")).toHaveTextContent("Model B");
  await choose("Default model", "Harness default");
  expect(readDefaultModel("claude-native")).toBe("");
  expect(readDefaultModel("codex-native")).toBe("model-a");
  expect(localStorage.getItem("omnigent:default-agent-id")).toBe("chosen-agent");
  await choose("Default model", "Use last selected model");
  expect(readDefaultModel("claude-native")).toBeUndefined();
  expect(useHostModelOptions).toHaveBeenLastCalledWith("host-a", "claude-native", true, {
    poll: false,
  });
});
// TRIUNE-FULL-AUDIT-9b1007a71df0c9
it("retains an unavailable configured model while explaining the startup fallback", () => {
  localStorage.setItem(
    "omnigent:default-model-by-harness",
    JSON.stringify({ "codex-native": "retired" }),
  );
  render(<DefaultModelSettings harness="codex-native" hostId="host-a" />);
  expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent("retired");
  expect(screen.getByRole("status")).toHaveTextContent("harness default");
  expect(readDefaultModel("codex-native")).toBe("retired");
});
