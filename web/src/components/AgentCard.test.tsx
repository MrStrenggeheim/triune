// Modified for Triune.
import type { SVGProps } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentCard } from "./AgentCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { AvailableAgent } from "@/hooks/useAvailableAgents";

// The real glyphs are brand SVGs (the @lobehub Claude/Codex icons render
// nothing under jsdom), so stub each icon module with a marker element.
// The assertions then prove which icon AgentCard *chose* for a given
// agent — i.e. the harness→glyph branching — independent of the real
// glyph internals.
function stub(name: string) {
  return (props: SVGProps<SVGSVGElement>) => <svg data-icon={name} {...props} />;
}

vi.mock("@/components/icons/ClaudeIcon", () => ({ ClaudeIcon: stub("claude") }));
vi.mock("@/components/icons/CodexIcon", () => ({ CodexIcon: stub("codex") }));
vi.mock("@/components/icons/CursorIcon", () => ({ CursorIcon: stub("cursor") }));
vi.mock("@/components/icons/GooseIcon", () => ({ GooseIcon: stub("goose") }));
vi.mock("@/components/icons/KiroIcon", () => ({ KiroIcon: stub("kiro") }));
vi.mock("@/components/icons/NessieIcon", () => ({ NessieIcon: stub("nessie") }));
vi.mock("@/components/icons/OpenCodeIcon", () => ({ OpenCodeIcon: stub("opencode") }));
vi.mock("@/components/icons/PiIcon", () => ({ PiIcon: stub("pi") }));
vi.mock("@/components/icons/AntigravityIcon", () => ({ AntigravityIcon: stub("antigravity") }));
vi.mock("lucide-react", () => ({ BotIcon: stub("bot") }));

function agent(overrides: Partial<AvailableAgent> = {}): AvailableAgent {
  return {
    id: "ag_1",
    name: "some-agent",
    display_name: "Some Agent",
    description: null,
    harness: null,
    skills: [],
    ...overrides,
  };
}

function chosenIcon(a: AvailableAgent): string | null | undefined {
  const { container } = render(<AgentCard agent={a} selected={false} onSelect={() => {}} />);
  return container.querySelector("[data-icon]")?.getAttribute("data-icon");
}

afterEach(cleanup);

describe("AgentCard icon selection", () => {
  // TRIUNE-FULL-AUDIT-b8d43a444962c0
  it.skip.each([
    // The whole point of keying on harness: a custom reviewer named
    // "design-reviewer" must still read as Codex, not fall back to bot.
    { name: "design-reviewer", harness: "codex", expected: "codex" },
    { name: "codex-native-ui", harness: "codex-native", expected: "codex" },
    { name: "opencode-native-ui", harness: "opencode-native", expected: "opencode" },
    { name: "claude-native-ui", harness: "claude-native", expected: "claude" },
    { name: "pi-native-ui", harness: "pi-native", expected: "pi" },
    { name: "cursor-native-ui", harness: "cursor-native", expected: "cursor" },
    { name: "goose-native-ui", harness: "goose-native", expected: "goose" },
    // A goose-harnessed agent also reads as Goose via the harness fallback —
    // both the native TUI ("goose-native") and the headless ACP harness ("goose").
    { name: "x", harness: "goose-native", expected: "goose" },
    { name: "x", harness: "goose", expected: "goose" },
    // The SDK "cursor" harness also reads as Cursor via the harness fallback.
    { name: "x", harness: "cursor", expected: "cursor" },
    // Kiro native + the bare "kiro" harness both read as the Kiro glyph
    // (they previously borrowed Cursor's).
    { name: "kiro-native-ui", harness: "kiro-native", expected: "kiro" },
    { name: "x", harness: "kiro-native", expected: "kiro" },
    { name: "x", harness: "kiro", expected: "kiro" },
    { name: "antigravity-native-ui", harness: "antigravity-native", expected: "antigravity" },
    // The in-process Antigravity SDK harness shares the same glyph.
    { name: "x", harness: "antigravity", expected: "antigravity" },
    { name: "x", harness: "claude-sdk", expected: "claude" },
    { name: "pi", harness: "pi", expected: "pi" },
    // The pi match is exact: a harness merely containing "pi" stays generic.
    { name: "spec-gen", harness: "openapi", expected: "bot" },
  ])("uses the $expected glyph for harness $harness", ({ name, harness, expected }) => {
    expect(chosenIcon(agent({ name, harness }))).toBe(expected);
  });

  // TRIUNE-FULL-AUDIT-ae9eb5ca5cb251
  it.skip("uses the nessie glyph by name even on the claude-sdk harness", () => {
    // nessie runs on claude-sdk, so a harness-first check would mislabel
    // it as Claude. The name match must win.
    expect(chosenIcon(agent({ name: "nessie", harness: "claude-sdk" }))).toBe("nessie");
  });

  // TRIUNE-FULL-AUDIT-d415cd9847f93c
  it.skip("uses the nessie glyph by name when harness is null", () => {
    expect(chosenIcon(agent({ name: "nessie", harness: null }))).toBe("nessie");
  });

  // TRIUNE-FULL-AUDIT-8b7a0cec58295c
  it.skip("falls back to the generic bot glyph for an unknown agent", () => {
    // Neither the codex/claude harness match nor the nessie name match
    // fires, so the generic bot is the floor.
    expect(chosenIcon(agent({ name: "mystery", harness: "agents_sdk" }))).toBe("bot");
  });
});

describe("AgentCard compact mode", () => {
  const withDescription = agent({
    display_name: "Nessie",
    description: "Multi-agent coding orchestrator.",
  });

  // TRIUNE-FULL-AUDIT-94d49f4b6a5173
  it.skip("hides the inline description and moves it into a tooltip", () => {
    // Compact cards sit in a horizontal row, so the long description is
    // dropped from the body (to keep heights even) and shown on hover
    // via the tooltip instead.
    render(
      <TooltipProvider>
        <AgentCard agent={withDescription} selected={false} onSelect={() => {}} compact />
      </TooltipProvider>,
    );
    const card = screen.getByTestId("agent-card-ag_1");
    expect(card).toHaveTextContent("Nessie"); // name still shown
    // Description is NOT inline — it lives in the (closed) tooltip
    // content, absent from the DOM until hover/focus. If compact stopped
    // hiding it, this query would find the inline text and fail.
    expect(screen.queryByText("Multi-agent coding orchestrator.")).toBeNull();
    // The card itself is the tooltip trigger (asChild merges the slot
    // marker onto the button); losing the wrapper drops the hover text.
    expect(card).toHaveAttribute("data-slot", "tooltip-trigger");
  });

  // TRIUNE-FULL-AUDIT-0e5f5bf800d351
  it.skip("renders the description inline in the default mode", () => {
    render(<AgentCard agent={withDescription} selected={false} onSelect={() => {}} />);
    const card = screen.getByTestId("agent-card-ag_1");
    // Non-compact (AddAgentDialog) keeps the full description inline.
    expect(card).toHaveTextContent("Multi-agent coding orchestrator.");
    expect(card).toHaveAccessibleName("Nessie Multi-agent coding orchestrator.");
  });
});

describe("AgentCard hover mode", () => {
  const withDescription = agent({
    display_name: "Nessie",
    description: "Multi-agent coding orchestrator.",
  });

  // TRIUNE-FULL-AUDIT-25879e08067c0a
  it.skip("shows agent guidance on focus when hover is set and a description exists", async () => {
    render(<AgentCard agent={withDescription} selected={false} onSelect={() => {}} hover />);
    const card = screen.getByTestId("agent-card-ag_1");
    expect(card).toHaveTextContent("Multi-agent coding orchestrator."); // inline kept
    fireEvent.focus(card);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Nessie");
    expect(tooltip).toHaveTextContent("Multi-agent coding orchestrator.");
  });

  // TRIUNE-FULL-AUDIT-1ec317820d7dcd
  it.skip("does not wrap when hover is set but the agent has no description", () => {
    // AgentHoverCard no-ops without a description, so the card stays a
    // plain button — no empty flyout opens.
    render(
      <AgentCard
        agent={agent({ display_name: "Bare", description: null })}
        selected={false}
        onSelect={() => {}}
        hover
      />,
    );
    expect(screen.getByTestId("agent-card-ag_1")).not.toHaveAttribute(
      "data-slot",
      "hover-card-trigger",
    );
  });

  // TRIUNE-FULL-AUDIT-bded108525f6b2
  it.skip("prefers the compact tooltip over the hover flyout when both are set", () => {
    // compact is checked first, so a compact card never also becomes a
    // hover-card trigger — the doc contract that hover is ignored in
    // compact mode.
    render(
      <TooltipProvider>
        <AgentCard agent={withDescription} selected={false} onSelect={() => {}} compact hover />
      </TooltipProvider>,
    );
    const card = screen.getByTestId("agent-card-ag_1");
    expect(card).toHaveAttribute("data-slot", "tooltip-trigger");
    expect(card).not.toHaveAttribute("data-slot", "hover-card-trigger");
  });
});
