import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copyText } from "@/lib/clipboard";
import {
  AcpHarnessOptions,
  AcpHarnessSettings,
  AddAcpHarness,
  type AcpPreset,
} from "./AddAcpHarness";

vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/components/ui/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/components/blocks/TerminalView", () => ({ TerminalView: () => null }));

const props = {
  hostName: "Remote host",
  existingHarnessIds: ["gemini-native", "acp:junie"],
  query: "",
  onRefresh: vi.fn(),
};

function Registration({ query, ...registration }: typeof props) {
  const [preset, setPreset] = useState<AcpPreset | null>(null);
  return preset ? (
    <AddAcpHarness {...registration} preset={preset} />
  ) : (
    <AcpHarnessOptions
      query={query}
      existingHarnessIds={registration.existingHarnessIds}
      onSelect={setPreset}
    />
  );
}

function enter(label: RegExp, value: string) {
  fireEvent.change(screen.getByRole("textbox", { name: label }), { target: { value } });
}

describe("custom ACP", () => {
  beforeEach(() => vi.clearAllMocks());

  it("filters by command, skips existing agents, and leaves the selected command editable", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Registration {...props} />);
    expect(screen.queryByRole("button", { name: /Gemini|Junie/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Mistral Vibe/ })).toBeVisible();
    rerender(<Registration {...props} query="--STDIO" />);
    expect(screen.queryByRole("button", { name: /Mistral Vibe/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: /Copilot/ }));
    expect(screen.getByLabelText("Launch command")).toHaveValue("copilot --acp --stdio");
    enter(/Launch command/, "copilot --acp --stdio --profile work");
    expect(copyText).not.toHaveBeenCalled();
    expect(props.onRefresh).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Copy registration command" }));
    expect(copyText).toHaveBeenCalledWith(
      "triune config add-acp -- 'GitHub Copilot CLI' 'copilot --acp --stdio --profile work'",
    );
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(props.onRefresh).toHaveBeenCalledOnce();
    rerender(<Registration {...props} existingHarnessIds={["acp:github-copilot-cli"]} />);
    expect(screen.getByRole("status")).toHaveTextContent("GitHub Copilot CLI");
    expect(screen.getByLabelText("Launch command")).toHaveValue(
      "copilot --acp --stdio --profile work",
    );
  });

  it("quotes custom inputs, blocks secret assignments, and keeps drafts during corrections", async () => {
    const user = userEvent.setup();
    render(<Registration {...props} query="custom" />);
    await user.click(screen.getByRole("button", { name: "Add custom ACP" }));
    enter(/Agent name/, "Junie");
    enter(/Launch command/, '"/opt/My Agent" --stdio "$(literal)"');
    expect(screen.queryByRole("button", { name: "Copy registration command" })).toBeNull();
    enter(/Agent name/, "Jane's helper");
    expect(screen.getByLabelText("Model (optional)")).not.toBeVisible();
    await user.click(screen.getByText("Advanced"));
    enter(/Model/, "small");
    enter(/Host variables/, "API_KEY=private");
    expect(screen.queryByRole("button", { name: "Copy registration command" })).toBeNull();
    expect(screen.queryByText(/private/)).toBeNull();
    enter(/Host variables/, "API_KEY, TEAM, API_KEY");
    await user.click(screen.getByText("Advanced"));
    await user.click(screen.getByRole("button", { name: "Copy registration command" }));
    expect(copyText).toHaveBeenCalledWith(
      `triune config add-acp --model 'small' --env API_KEY --env TEAM -- 'Jane'"'"'s helper' '"/opt/My Agent" --stdio "$(literal)"'`,
    );
  });

  it("keeps the OpenClaw relay off in both registration paths", async () => {
    const user = userEvent.setup();
    render(<Registration {...props} query="claw" />);
    await user.click(screen.getByRole("button", { name: /OpenClaw/ }));
    await user.click(screen.getByText("Advanced"));
    expect(screen.getByRole("switch")).not.toBeChecked();
    enter(/Launch command/, "openclaw acp --token private");
    expect(screen.queryByRole("button", { name: "Copy registration command" })).toBeNull();
    enter(/Launch command/, "openclaw acp --token-file /keys/gateway");
    await user.click(screen.getByRole("button", { name: "Copy registration command" }));
    expect(copyText).toHaveBeenCalledWith(
      "triune config add-acp --no-mcp -- 'OpenClaw' 'openclaw acp --token-file /keys/gateway'",
    );
    await user.click(screen.getByText(/Older CLI/));
    await user.click(screen.getByRole("button", { name: "Copy YAML entry" }));
    expect(copyText).toHaveBeenLastCalledWith(
      'acp:\n  agents:\n    - {"name":"OpenClaw","command":"openclaw acp --token-file /keys/gateway","omnigent_mcp":false}',
    );
  });

  it("binds remote setup to the server's agent ID and hides registration when configured", () => {
    const detail = { hostName: "Laptop", harness: "acp:gemini-cli", name: "Gemini CLI" };
    const { rerender } = render(<AcpHarnessSettings {...detail} configured={false} />);
    expect(screen.getByLabelText("Agent name")).toHaveAttribute("readonly");
    expect(screen.getByLabelText("Launch command")).toHaveValue("gemini --acp");
    rerender(<AcpHarnessSettings {...detail} configured />);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText(/acp:gemini-cli/)).toBeVisible();
  });
});
