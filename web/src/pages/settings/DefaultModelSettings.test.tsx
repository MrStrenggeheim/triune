// Modified for Triune.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DefaultModelSettings } from "./DefaultModelSettings";
import { readDefaultModel } from "@/lib/defaultModelPreferences";
import { useHostModelOptions } from "@/hooks/useHosts";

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

it("returns focus to Default model on Escape without changing the model", async () => {
  const user = userEvent.setup();
  render(<DefaultModelSettings harness="codex-native" hostId="host-a" />);
  expect(screen.queryByRole("combobox", { name: "New sessions use" })).toBeNull();
  const trigger = screen.getByRole("combobox", { name: "Default model" });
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
  expect(readDefaultModel("codex-native")).toBeUndefined();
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
