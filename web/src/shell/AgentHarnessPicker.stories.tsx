// Modified for Triune.
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { userEvent, within } from "storybook/test";
import type { AvailableAgent } from "@/hooks/useAvailableAgents";
import type { Host } from "@/hooks/useHosts";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import { StoryQueryRouter } from "@/storybook/StoryProviders";
import { ComposerAgentIcon } from "@/components/ComposerAgentIcon";
import {
  ComposerConfigSections,
  composerTargetSection,
} from "@/components/composer/ComposerConfigSections";
import { composerTargets, isHarnessTarget } from "@/hooks/useComposerTargets";
import { AgentHarnessPicker } from "./NewChatDialog";

const agent = (
  overrides: Partial<AvailableAgent> &
    Pick<AvailableAgent, "id" | "name" | "display_name" | "harness">,
): AvailableAgent => ({
  description: `${overrides.display_name} integration`,
  skills: [],
  builtin: true,
  ...overrides,
});

const claude = agent({
  id: "agent-claude",
  name: "claude-native-ui",
  display_name: "Claude Code",
  harness: "claude-native",
});
const codex = agent({
  id: "agent-codex",
  name: "codex-native-ui",
  display_name: "Codex",
  harness: "codex-native",
});
const cursor = agent({
  id: "agent-cursor",
  name: "cursor-native-ui",
  display_name: "Cursor",
  harness: "cursor-native",
});
const polly = agent({
  id: "agent-polly",
  name: "polly",
  display_name: "Polly",
  harness: "claude-sdk",
});
const debby = agent({
  id: "agent-debby",
  name: "debby",
  display_name: "Debby",
  harness: "claude-sdk",
});
const customReviewer = agent({
  id: "agent-reviewer",
  name: "pr-reviewer",
  display_name: "PR Reviewer",
  harness: "claude-sdk",
  builtin: false,
});
const manyCustomAgents = Array.from({ length: 24 }, (_, index) =>
  agent({
    id: `agent-custom-${index}`,
    name: `custom-agent-${index}`,
    display_name: `Custom Agent ${index + 1}`,
    harness: "claude-sdk",
    builtin: false,
  }),
);

const readyHost: Host = {
  host_id: "host-story",
  name: "Dev MacBook",
  owner: "developer",
  status: "online",
  configured_harnesses: {
    // claude-sdk backs the polly/debby/custom (SDK) agents; a host reporting the
    // native harnesses reports the SDK ones too, so include it or those agents
    // read as unconfigured.
    "claude-sdk": true,
    "claude-native": true,
    "codex-native": true,
    "cursor-native": true,
    "opencode-native": true,
    "pi-native": true,
    "kiro-native": true,
    "antigravity-native": true,
    "kimi-native": true,
  },
};

function Picker({ agents, selected, host = readyHost, ...props }: PickerArgs) {
  const [id, setId] = useState(selected);
  const active = agents.find((item) => item.id === id);
  const section = composerTargetSection({
    prefix: "new-chat-landing",
    targets: composerTargets({ agents, host, profiles: false }),
    selectedAgentId: id,
    selectedAccountId: null,
    onSelect: (target) => setId(target.agent.id),
  });
  return (
    <AgentHarnessPicker
      agentEntries={agents.filter((item) => !isHarnessTarget(item))}
      harnessEntries={agents.filter(isHarnessTarget)}
      effectiveAgentId={id}
      agentLabel={active?.display_name ?? "No agents"}
      hasAgents={agents.length > 0}
      host={host}
      triggerIcon={active && <ComposerAgentIcon agent={active} />}
      {...props}
    >
      <ComposerConfigSections columns account={section} />
    </AgentHarnessPicker>
  );
}

interface PickerArgs {
  agents: AvailableAgent[];
  selected: string | null;
  host?: Host;
  triggerDetails?: { label: string; value: string }[];
}

const meta = {
  title: "Components/Agents/AgentHarnessPicker",
  component: Picker,
  tags: ["visual-snapshot"],
  args: { agents: [claude, codex, cursor, polly, debby, customReviewer], selected: claude.id },
  decorators: [
    (Story) => (
      <CapabilitiesProvider info={FALLBACK_SERVER_INFO}>
        <StoryQueryRouter>
          <div className="flex min-h-[480px] w-[620px] items-end justify-end rounded-xl border bg-card p-4">
            <Story />
          </div>
        </StoryQueryRouter>
      </CapabilitiesProvider>
    ),
  ],
} satisfies Meta<typeof Picker>;

export default meta;
type Story = StoryObj<typeof meta>;

const openPicker: Story["play"] = async ({ canvasElement }) => {
  await userEvent.click(within(canvasElement).getByTestId("new-chat-landing-agent-select"));
};

export const ReadyOnHost: Story = { play: openPicker };

export const NeedsSignIn: Story = {
  args: {
    host: {
      ...readyHost,
      configured_harnesses: { ...readyHost.configured_harnesses, "codex-native": "needs-auth" },
    },
  },
  play: openPicker,
};

export const SelectedHarnessUnavailable: Story = {
  args: {
    host: {
      ...readyHost,
      configured_harnesses: { ...readyHost.configured_harnesses, "claude-native": false },
    },
  },
  play: openPicker,
};

export const ManyAgents: Story = {
  args: { agents: [claude, codex, polly, ...manyCustomAgents] },
  play: openPicker,
};

export const ModelAndEffort: Story = {
  args: {
    triggerDetails: [
      { label: "Model", value: "Opus 4.8" },
      { label: "Effort", value: "High" },
    ],
  },
};

export const NoAgents: Story = { args: { agents: [], selected: null } };
